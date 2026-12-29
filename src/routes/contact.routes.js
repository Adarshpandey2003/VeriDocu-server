import express from 'express';
import rateLimit from 'express-rate-limit';
import { body, validationResult } from 'express-validator';
import { AppError } from '../middleware/errorHandler.js';
import { sendContactMessage } from '../utils/mailer.js';

const router = express.Router();

const SUBJECTS = {
  general: 'General Inquiry',
  sales: 'Sales & Pricing',
  support: 'Technical Support',
  verification: 'Verification Question',
  partnership: 'Partnership Opportunity',
  billing: 'Billing & Payments',
  feedback: 'Feedback',
  other: 'Other',
};

const contactLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many messages, please try again later.' },
});

// @route   POST /api/contact
// @desc    Email a contact form message to the VeriBoard team
// @access  Public
router.post(
  '/',
  contactLimiter,
  [
    body('name').isString().trim().isLength({ min: 1, max: 100 }).withMessage('Name is required'),
    body('email').isEmail().withMessage('Valid email is required'),
    body('company').optional().isString().trim().isLength({ max: 150 }).withMessage('Company name is too long'),
    body('subject').isIn(Object.keys(SUBJECTS)).withMessage('Please select a subject'),
    body('message').isString().trim().isLength({ min: 1, max: 5000 }).withMessage('Message must be 1 to 5000 characters'),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({
          success: false,
          message: errors.array()[0].msg,
          errors: errors.array(),
        });
      }

      const { name, email, company, subject, message } = req.body;
      const result = await sendContactMessage({
        name, email, company, subjectLabel: SUBJECTS[subject], message,
      });

      // Never report success for a message nobody will receive.
      if (!result?.ok) {
        return next(new AppError('Your message could not be sent. Please email us instead.', 502));
      }
      res.status(201).json({ success: true, message: 'Message sent' });
    } catch (error) {
      next(error);
    }
  }
);

export default router;
