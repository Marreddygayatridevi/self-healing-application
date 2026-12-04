export const analysisStages = [
  'documentation-analysis',
  'test-case-generation',
  'test-execution',
  'failure-analysis',
  'proposed-fix-review',
] as const

export type AnalysisStage = (typeof analysisStages)[number]
