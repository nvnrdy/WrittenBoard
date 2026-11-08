import { describe, it, expect } from 'vitest'
import { nicknameSchema, textSubmissionSchema, reportSchema, reportResolutionSchema } from '../lib/validation'

describe('nickname', () => {
  it('rejects short', () => { expect(nicknameSchema.safeParse('ab').success).toBe(false) })
  it('accepts valid', () => { expect(nicknameSchema.safeParse('cool_user-123').success).toBe(true) })
  it('rejects reserved', () => { expect(nicknameSchema.safeParse('admin').success).toBe(false) })
})

describe('text submission', () => {
  it('rejects over 500', () => {
    expect(textSubmissionSchema.safeParse({ content: 'a'.repeat(501), type: 'text' }).success).toBe(false)
  })
  it('accepts 500', () => {
    expect(textSubmissionSchema.safeParse({ content: 'a'.repeat(500), type: 'text' }).success).toBe(true)
  })
})

describe('reports', () => {
  const id = '123e4567-e89b-12d3-a456-426614174000'

  it('requires uuid submission id', () => {
    expect(reportSchema.safeParse({ submission_id: 'nope', reason: 'spam' }).success).toBe(false)
    expect(reportSchema.safeParse({ submission_id: id, reason: 'spam' }).success).toBe(true)
  })

  it('trims a submission id and bounds details and reasons', () => {
    expect(reportSchema.safeParse({ submission_id: ` ${id} `, reason: 'other', details: 'x'.repeat(1000) }).success).toBe(true)
    expect(reportSchema.safeParse({ submission_id: id, reason: 'spam', details: 'x'.repeat(1001) }).success).toBe(false)
    expect(reportSchema.safeParse({ submission_id: id, reason: 'Spam' }).success).toBe(false)
    expect(reportSchema.safeParse({ submission_id: '00000000-0000-0000-0000-000000000000', reason: 'spam' }).success).toBe(false)
    expect(reportSchema.safeParse({ submission_id: `${id}/admin`, reason: 'spam' }).success).toBe(false)
  })

  it('bounds moderator notes', () => {
    expect(reportResolutionSchema.safeParse({ status: 'resolved', notes: 'n'.repeat(1000) }).success).toBe(true)
    expect(reportResolutionSchema.safeParse({ status: 'dismissed' }).success).toBe(true)
    expect(reportResolutionSchema.safeParse({ status: 'resolved', notes: 'n'.repeat(1001) }).success).toBe(false)
    expect(reportResolutionSchema.safeParse({ status: 'closed', notes: 'nope' }).success).toBe(false)
  })
})
