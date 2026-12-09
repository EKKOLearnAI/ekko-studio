export interface ChangelogEntry {
  version: string
  date: string
  changes: string[]
}

export const changelog: ChangelogEntry[] = [
  {
    version: '0.8.40',
    date: '2026-12-09',
    changes: [
      'changelog.new_0_8_40_1',
      'changelog.new_0_8_40_2',
      'changelog.new_0_8_40_3',
      'changelog.new_0_8_40_4',
    ],
  },
  {
    version: '0.8.39',
    date: '2026-12-05',
    changes: [
      'changelog.new_0_8_39_1',
      'changelog.new_0_8_39_2',
    ],
  },
  {
    version: '0.8.38',
    date: '2026-12-05',
    changes: [
      'changelog.new_0_8_38_1',
      'changelog.new_0_8_38_2',
      'changelog.new_0_8_38_3',
    ],
  },
]
