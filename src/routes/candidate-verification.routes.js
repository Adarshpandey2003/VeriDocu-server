import express from 'express';
import pool from '../config/database.js';
import { protect, authorize } from '../middleware/auth.js';
import { createUpload } from '../utils/upload.js';
import { supabase } from '../config/supabase.js';
import { signImageUrl } from '../utils/supabaseStorage.js';
import path from 'path';

const router = express.Router();

const upload = createUpload({ allow: ['jpeg', 'jpg', 'png', 'pdf'] });

// Get candidate's employment history with verification status
router.get('/employment-history', protect, authorize('candidate'), async (req, res) => {
  try {
    // First get the candidate ID from user ID
    let candidateResult = await pool.query(
      'SELECT id FROM candidates WHERE user_id = $1',
      [req.user.id]
    );

    // Auto-create candidate profile if it doesn't exist
    if (candidateResult.rows.length === 0) {
      const createResult = await pool.query(
        'INSERT INTO candidates (user_id, created_at, updated_at) VALUES ($1, NOW(), NOW()) RETURNING id',
        [req.user.id]
      );
      candidateResult = createResult;
    }

    const candidateId = candidateResult.rows[0].id;

    const result = await pool.query(`
      SELECT 
        eh.id,
        eh.candidate_id,
        eh.position,
        eh.start_date,
        eh.end_date,
        eh.is_current,
        eh.description,
        eh.location,
        eh.verification_status,
        eh.verification_type,
        eh.document_url,
        eh.rejection_reason,
        eh.notes,
        eh.verified_at,
        eh.created_at,
        COALESCE(c.name, cn.name, eh.company_name) as company_name,
        COALESCE(c.logo_url, cn.logo_url) as company_logo,
        COALESCE(c.slug, cn.slug) as company_slug
      FROM employment_history eh
      LEFT JOIN companies c ON eh.company_id = c.id
      -- Most rows were saved with a typed company name and no company_id, so
      -- the id join alone finds no logo. Fall back to an exact name match.
      LEFT JOIN LATERAL (
        SELECT c2.name, c2.logo_url, c2.slug
        FROM companies c2
        WHERE eh.company_id IS NULL
          AND eh.company_name IS NOT NULL
          AND LOWER(TRIM(c2.name)) = LOWER(TRIM(eh.company_name))
        ORDER BY c2.is_verified DESC NULLS LAST
        LIMIT 1
      ) cn ON TRUE
      WHERE eh.candidate_id = $1
      ORDER BY eh.start_date DESC
    `, [candidateId]);

    // Logos are stored as bucket paths — the clients can only render them signed.
    const employments = await Promise.all(result.rows.map(async row => ({
      id: row.id,
      position: row.position,
      companyName: row.company_name,
      companyLogoUrl: await signImageUrl(row.company_logo),
      companySlug: row.company_slug,
      location: row.location,
      startDate: row.start_date,
      endDate: row.end_date,
      isCurrent: row.is_current,
      description: row.description,
      verificationStatus: row.verification_status,
      verificationType: row.verification_type,
      documentUrl: row.document_url,
      rejectionReason: row.rejection_reason,
      notes: row.notes,
      verifiedAt: row.verified_at,
      createdAt: row.created_at
    })));

    res.json({ employments });
  } catch (error) {
    console.error('Error fetching employment history:', error);
    res.status(500).json({ message: 'Failed to fetch employment history' });
  }
});

// Search companies
router.get('/search-companies', protect, authorize('candidate'), async (req, res) => {
  try {
    const { q } = req.query;

    if (!q || q.length < 2) {
      return res.json({ companies: [] });
    }

    const result = await pool.query(`
      SELECT 
        id,
        name,
        location,
        industry,
        size,
        is_verified
      FROM companies
      WHERE 
        name ILIKE $1 OR 
        location ILIKE $1
      ORDER BY 
        is_verified DESC,
        name ASC
      LIMIT 20
    `, [`%${q}%`]);

    res.json({ companies: result.rows });
  } catch (error) {
    console.error('Error searching companies:', error);
    res.status(500).json({ message: 'Failed to search companies' });
  }
});

// Update employment with verification document
router.post('/employment-verification/update', protect, authorize('candidate'), upload.single('document'), async (req, res) => {
  try {
    const { employmentId, verificationType, companyId } = req.body;

    if (!employmentId) {
      return res.status(400).json({ message: 'Employment ID is required' });
    }

    if (!req.file) {
      return res.status(400).json({ message: 'Verification document is required' });
    }

    // Get candidate_id from user_id
    const candidateResult = await pool.query(
      'SELECT id FROM candidates WHERE user_id = $1',
      [req.user.id]
    );

    if (candidateResult.rows.length === 0) {
      return res.status(404).json({ message: 'Candidate profile not found' });
    }

    const candidateId = candidateResult.rows[0].id;

    // Verify the employment belongs to this candidate
    const employmentCheck = await pool.query(
      'SELECT id FROM employment_history WHERE id = $1 AND candidate_id = $2',
      [employmentId, candidateId]
    );

    if (employmentCheck.rows.length === 0) {
      return res.status(404).json({ message: 'Employment record not found or access denied' });
    }

    // Upload to Supabase Storage
    const fileExt = path.extname(req.file.originalname);
    const fileName = `candidate-${candidateId}-${Date.now()}${fileExt}`;
    const filePath = `verification_docs/employment-verifications/${fileName}`;

    const { data: uploadData, error: uploadError } = await supabase.storage
      .from('VeriBoard_bucket')
      .upload(filePath, req.file.buffer, {
        contentType: req.file.mimetype,
        upsert: false
      });

    if (uploadError) {
      console.error('Supabase upload error:', uploadError);
      return res.status(500).json({ message: 'Failed to upload document' });
    }

    // Get public URL
    const { data: { publicUrl } } = supabase.storage
      .from('VeriBoard_bucket')
      .getPublicUrl(filePath);

    // Determine verification status based on type
    const verificationStatus = verificationType === 'manual' ? 'pending' : 'in_review';

    // Update employment record.
    // Use COALESCE for company_id: if the re-upload form doesn't supply a new companyId (the
    // common case), preserve the existing value so the company portal link is never broken.
    const updateResult = await pool.query(`
      UPDATE employment_history 
      SET 
        company_id = COALESCE($1, company_id),
        document_url = $2,
        verification_status = $3,
        verification_type = $4,
        rejection_reason = NULL,
        updated_at = NOW()
      WHERE id = $5 AND candidate_id = $6
      RETURNING *
    `, [companyId || null, publicUrl, verificationStatus, verificationType || 'auto', employmentId, candidateId]);

    res.json({
      message: 'Verification document uploaded successfully',
      employment: updateResult.rows[0]
    });
  } catch (error) {
    console.error('Error updating employment verification:', error);
    res.status(500).json({ message: 'Failed to upload verification document' });
  }
});

// Get signed URL for employment document
router.get('/employment-document/:employmentId', protect, authorize('candidate'), async (req, res) => {
  try {
    const { employmentId } = req.params;

    // Get candidate_id from user_id
    const candidateResult = await pool.query(
      'SELECT id FROM candidates WHERE user_id = $1',
      [req.user.id]
    );

    if (candidateResult.rows.length === 0) {
      return res.status(404).json({ message: 'Candidate profile not found' });
    }

    const candidateId = candidateResult.rows[0].id;

    // Get employment document URL
    const employmentResult = await pool.query(
      'SELECT document_url FROM employment_history WHERE id = $1 AND candidate_id = $2',
      [employmentId, candidateId]
    );

    if (employmentResult.rows.length === 0 || !employmentResult.rows[0].document_url) {
      return res.status(404).json({ message: 'Document not found' });
    }

    const documentUrl = employmentResult.rows[0].document_url;

    // Extract file path from public URL
    // Format: https://xxx.supabase.co/storage/v1/object/public/VeriBoard_bucket/path/to/file.pdf
    const urlParts = documentUrl.split('/VeriBoard_bucket/');
    if (urlParts.length < 2) {
      return res.status(400).json({ message: 'Invalid document URL format' });
    }
    const filePath = urlParts[1];

    // Generate signed URL (valid for 1 hour)
    const { data, error } = await supabase.storage
      .from('VeriBoard_bucket')
      .createSignedUrl(filePath, 3600);

    if (error) {
      console.error('Error creating signed URL:', error);
      return res.status(500).json({ message: 'Failed to generate document access URL' });
    }

    res.json({ url: data.signedUrl });
  } catch (error) {
    console.error('Error getting employment document:', error);
    res.status(500).json({ message: 'Failed to retrieve document' });
  }
});

// Add employment with verification request
router.post('/employment-verification', protect, authorize('candidate'), upload.single('document'), async (req, res) => {
  const client = await pool.connect();
  
  try {
    await client.query('BEGIN');

    const {
      position,
      companyName,
      location,
      startDate,
      endDate,
      isCurrent,
      verificationType,
      companyId
    } = req.body;

    if (!req.file) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'Verification document is required' });
    }

    // Upload to Supabase Storage
    const fileExt = path.extname(req.file.originalname);
    const fileName = `candidate-${req.user.id}-${Date.now()}${fileExt}`;
    const filePath = `verification_docs/employment-verifications/${fileName}`;

    const { data: uploadData, error: uploadError } = await supabase.storage
      .from('VeriBoard_bucket')
      .upload(filePath, req.file.buffer, {
        contentType: req.file.mimetype,
        upsert: false
      });

    if (uploadError) {
      await client.query('ROLLBACK');
      console.error('Supabase upload error:', uploadError);
      return res.status(500).json({ message: 'Failed to upload document' });
    }

    // Get public URL
    const { data: { publicUrl } } = supabase.storage
      .from('VeriBoard_bucket')
      .getPublicUrl(filePath);

    // Get candidate ID from user ID
    const candidateResult = await client.query(
      'SELECT id FROM candidates WHERE user_id = $1',
      [req.user.id]
    );

    if (candidateResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Candidate profile not found' });
    }

    const candidateId = candidateResult.rows[0].id;

    // Insert employment record
    const insertResult = await client.query(`
      INSERT INTO employment_history (
        candidate_id,
        company_id,
        company_name,
        position,
        location,
        start_date,
        end_date,
        is_current,
        verification_status,
        verification_type,
        document_url,
        created_at,
        updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW(), NOW())
      RETURNING *
    `, [
      candidateId,
      companyId || null,
      companyName,
      position,
      location || null,
      startDate,
      isCurrent === 'true' ? null : endDate,
      isCurrent === 'true',
      verificationType === 'manual' ? 'pending' : 'in_review',
      verificationType || 'auto',
      publicUrl
    ]);

    await client.query('COMMIT');

    res.status(201).json({
      message: 'Employment verification request submitted successfully',
      employment: insertResult.rows[0]
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error adding employment verification:', error);
    res.status(500).json({ message: 'Failed to submit verification request' });
  } finally {
    client.release();
  }
});

// ============= EDUCATION VERIFICATION ROUTES =============

// Get candidate's education history with verification status
router.get('/education-history', protect, authorize('candidate'), async (req, res) => {
  try {
    // First get the candidate ID from user ID
    let candidateResult = await pool.query(
      'SELECT id FROM candidates WHERE user_id = $1',
      [req.user.id]
    );

    // Auto-create candidate profile if it doesn't exist
    if (candidateResult.rows.length === 0) {
      const createResult = await pool.query(
        'INSERT INTO candidates (user_id, created_at, updated_at) VALUES ($1, NOW(), NOW()) RETURNING id',
        [req.user.id]
      );
      candidateResult = createResult;
    }

    const candidateId = candidateResult.rows[0].id;

    const result = await pool.query(`
      SELECT 
        id,
        candidate_id,
        institution,
        degree,
        field_of_study,
        start_date,
        end_date,
        is_current,
        description,
        verification_status,
        verification_type,
        document_url,
        rejection_reason,
        verified_at,
        created_at
      FROM education_history
      WHERE candidate_id = $1
      ORDER BY start_date DESC
    `, [candidateId]);

    const educations = result.rows.map(row => ({
      id: row.id,
      institutionName: row.institution,
      degree: row.degree,
      fieldOfStudy: row.field_of_study,
      startDate: row.start_date,
      endDate: row.end_date,
      isCurrent: row.is_current,
      description: row.description,
      verificationStatus: row.verification_status,
      verificationType: row.verification_type,
      documentUrl: row.document_url,
      rejectionReason: row.rejection_reason,
      verifiedAt: row.verified_at,
      createdAt: row.created_at
    }));

    res.json({ educations });
  } catch (error) {
    console.error('Error fetching education history:', error);
    res.status(500).json({ message: 'Failed to fetch education history' });
  }
});

// Update education with verification document
router.post('/education-verification/update', protect, authorize('candidate'), upload.single('document'), async (req, res) => {
  try {
    const { educationId, verificationType } = req.body;

    if (!educationId) {
      return res.status(400).json({ message: 'Education ID is required' });
    }

    if (!req.file) {
      return res.status(400).json({ message: 'Verification document is required' });
    }

    // Get candidate_id from user_id
    const candidateResult = await pool.query(
      'SELECT id FROM candidates WHERE user_id = $1',
      [req.user.id]
    );

    if (candidateResult.rows.length === 0) {
      return res.status(404).json({ message: 'Candidate profile not found' });
    }

    const candidateId = candidateResult.rows[0].id;

    // Verify the education belongs to this candidate
    const educationCheck = await pool.query(
      'SELECT id FROM education_history WHERE id = $1 AND candidate_id = $2',
      [educationId, candidateId]
    );

    if (educationCheck.rows.length === 0) {
      return res.status(404).json({ message: 'Education record not found or access denied' });
    }

    // Upload to Supabase Storage
    const fileExt = path.extname(req.file.originalname);
    const fileName = `candidate-${candidateId}-edu-${Date.now()}${fileExt}`;
    const filePath = `verification_docs/education-verifications/${fileName}`;

    const { data: uploadData, error: uploadError } = await supabase.storage
      .from('VeriBoard_bucket')
      .upload(filePath, req.file.buffer, {
        contentType: req.file.mimetype,
        upsert: false
      });

    if (uploadError) {
      console.error('Supabase upload error:', uploadError);
      return res.status(500).json({ message: 'Failed to upload document' });
    }

    // Get public URL
    const { data: { publicUrl } } = supabase.storage
      .from('VeriBoard_bucket')
      .getPublicUrl(filePath);

    // Determine verification status
    const verificationStatus = verificationType === 'manual' ? 'pending' : 'in_review';

    // Update education record
    const updateResult = await pool.query(`
      UPDATE education_history 
      SET 
        document_url = $1,
        verification_status = $2,
        verification_type = $3,
        updated_at = NOW()
      WHERE id = $4 AND candidate_id = $5
      RETURNING *
    `, [publicUrl, verificationStatus, verificationType || 'auto', educationId, candidateId]);

    res.json({
      message: 'Verification document uploaded successfully',
      education: updateResult.rows[0]
    });
  } catch (error) {
    console.error('Error updating education verification:', error);
    res.status(500).json({ message: 'Failed to upload verification document' });
  }
});

// Get signed URL for education document
router.get('/education-document/:educationId', protect, authorize('candidate'), async (req, res) => {
  try {
    const { educationId } = req.params;

    // Get candidate_id from user_id
    const candidateResult = await pool.query(
      'SELECT id FROM candidates WHERE user_id = $1',
      [req.user.id]
    );

    if (candidateResult.rows.length === 0) {
      return res.status(404).json({ message: 'Candidate profile not found' });
    }

    const candidateId = candidateResult.rows[0].id;

    // Get education document URL
    const educationResult = await pool.query(
      'SELECT document_url FROM education_history WHERE id = $1 AND candidate_id = $2',
      [educationId, candidateId]
    );

    if (educationResult.rows.length === 0 || !educationResult.rows[0].document_url) {
      return res.status(404).json({ message: 'Document not found' });
    }

    const documentUrl = educationResult.rows[0].document_url;

    // Extract file path from public URL
    const urlParts = documentUrl.split('/VeriBoard_bucket/');
    if (urlParts.length < 2) {
      return res.status(400).json({ message: 'Invalid document URL format' });
    }
    const filePath = urlParts[1];

    // Generate signed URL (valid for 1 hour)
    const { data, error } = await supabase.storage
      .from('VeriBoard_bucket')
      .createSignedUrl(filePath, 3600);

    if (error) {
      console.error('Error creating signed URL:', error);
      return res.status(500).json({ message: 'Failed to generate document access URL' });
    }

    res.json({ url: data.signedUrl });
  } catch (error) {
    console.error('Error getting education document:', error);
    res.status(500).json({ message: 'Failed to retrieve document' });
  }
});

export default router;
