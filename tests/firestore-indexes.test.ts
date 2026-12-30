import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

type Index = {
  collectionGroup: string
  fields: { fieldPath: string; order: string }[]
}

const indexes = JSON.parse(readFileSync(resolve(process.cwd(), 'firestore.indexes.json'), 'utf8')).indexes as Index[]

function hasIndex(collectionGroup: string, fields: [string, string][]) {
  return indexes.some((index) =>
    index.collectionGroup === collectionGroup
    && index.fields.length === fields.length
    && index.fields.every((field, i) => field.fieldPath === fields[i][0] && field.order === fields[i][1]),
  )
}

describe('Firestore composite indexes used by the app', () => {
  it('covers owner history, moderation queues, reports, and cleanup', () => {
    expect(hasIndex('submissions', [['userId', 'ASCENDING'], ['createdAt', 'DESCENDING']])).toBe(true)
    expect(hasIndex('submissions', [['status', 'ASCENDING'], ['createdAt', 'ASCENDING']])).toBe(true)
    expect(hasIndex('submissions', [['status', 'ASCENDING'], ['updatedAt', 'ASCENDING']])).toBe(true)
    expect(hasIndex('submissions', [['status', 'ASCENDING'], ['updatedAt', 'DESCENDING']])).toBe(true)
    expect(hasIndex('broadcast_queue', [['status', 'ASCENDING'], ['createdAt', 'ASCENDING']])).toBe(true)
    expect(hasIndex('reports', [['status', 'ASCENDING'], ['createdAt', 'ASCENDING']])).toBe(true)
    expect(hasIndex('reports', [['reporterUid', 'ASCENDING'], ['submissionId', 'ASCENDING']])).toBe(true)
  })
})
