import { z } from 'zod'
import { SUBMISSION_ID_RE } from '@/lib/reports/ids'
import { REPORT_DETAILS_MAX, REPORT_NOTES_MAX } from '@/lib/reports/policy'

export const nicknameSchema = z.string()
  .trim()
  .min(3).max(24)
  .regex(/^[a-zA-Z0-9_.-]+$/, 'Only letters, numbers, _ . - allowed')
  .refine(s => !['admin', 'moderator', 'writtenboard', 'support', 'system'].includes(s.toLowerCase()), 'Reserved name')

export const textSubmissionSchema = z.object({
  content: z.string().trim().min(1).max(500),
  type: z.literal('text'),
})

export const REPORT_REASONS = [
  'sexual',
  'violence',
  'hate',
  'harassment',
  'spam',
  'doxxing',
  'copyright',
  'illegal',
  'other',
] as const

export const REPORT_REASON_LABELS: Record<(typeof REPORT_REASONS)[number], string> = {
  sexual: 'Sexual content',
  violence: 'Violence',
  hate: 'Hate',
  harassment: 'Harassment',
  spam: 'Spam',
  doxxing: 'Private personal information',
  copyright: 'Copyright',
  illegal: 'Illegal content',
  other: 'Other',
}

export const reportSchema = z.object({
  submission_id: z.string().trim().regex(SUBMISSION_ID_RE),
  reason: z.enum(REPORT_REASONS),
  details: z.string().trim().max(REPORT_DETAILS_MAX).optional(),
})

export const reportResolutionSchema = z.object({
  status: z.enum(['resolved', 'dismissed']),
  notes: z.string().trim().max(REPORT_NOTES_MAX).optional(),
})
