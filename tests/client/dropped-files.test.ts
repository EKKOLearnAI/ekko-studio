import { expect, it } from 'vitest'
import { readDroppedFiles } from '../../packages/client/src/utils/dropped-files'

const item = (name: string, isDirectory: boolean) => ({
  kind: 'file',
  webkitGetAsEntry: () => ({ name, isDirectory }),
  getAsFile: () => new File(['x'], name),
})
const drop = (items: unknown[], files: File[] = []) => ({ items, files }) as unknown as DataTransfer

it('separates folders from the files dropped with them', () => {
  const result = readDroppedFiles(drop([item('project', true), item('notes.txt', false), { kind: 'string' }]))
  expect(result.files.map(file => file.name)).toEqual(['notes.txt'])
  expect(result.folders).toEqual(['project'])
})

it('keeps files when the entry API or the item list is unavailable', () => {
  const file = new File(['x'], 'notes.txt')
  expect(readDroppedFiles(drop([{ kind: 'file', getAsFile: () => file }])).files).toEqual([file])
  expect(readDroppedFiles(drop([], [file]))).toEqual({ files: [file], folders: [] })
  expect(readDroppedFiles(null)).toEqual({ files: [], folders: [] })
})
