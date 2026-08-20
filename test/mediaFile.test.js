import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatFileSize, isSupportedMediaFile } from '../src/core/mediaFile.js'

test('isSupportedMediaFile accepts common audio and video extensions', () => {
  assert.equal(isSupportedMediaFile('lesson.mp3'), true)
  assert.equal(isSupportedMediaFile({ name: 'recording.MP4' }), true)
  assert.equal(isSupportedMediaFile('archive.zip'), false)
})

test('formatFileSize renders useful local file sizes', () => {
  assert.equal(formatFileSize(1024), '1 KB')
  assert.equal(formatFileSize(2 * 1024 * 1024), '2.0 MB')
  assert.equal(formatFileSize(2 * 1024 * 1024 * 1024), '2.00 GB')
})
