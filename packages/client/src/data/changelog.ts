export interface ChangelogEntry {
  version: string
  date: string
  changes: string[]
}

export const changelog: ChangelogEntry[] = [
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
  {
    version: '0.8.37',
    date: '2026-12-04',
    changes: [
      'changelog.new_0_8_37_1',
      'changelog.new_0_8_37_2',
      'changelog.new_0_8_37_3',
      'changelog.new_0_8_37_4',
      'changelog.new_0_8_37_5',
      'changelog.new_0_8_37_6',
      'changelog.new_0_8_37_7',
    ],
  },
]
