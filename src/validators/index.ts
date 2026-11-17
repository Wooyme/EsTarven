/**
 * Shared Pure-TypeScript Validators (`src/validators/`).
 *
 * Covers strictly the three cross-module, domain-agnostic validation purposes:
 * - Purpose 1 (`conciseness.ts`): Length caps, single-line normalization, style-free vocabulary/clause granularity, and source-proportional compression;
 * - Purpose 2 (`metadata-leak.ts`): Blocking or sanitizing internal filenames, machine IDs, hashes, numeric confidence scores, Observer terms, and meta-ontology leaks;
 * - Purpose 6 (`identifier-safety.ts`): Path/Markdown/ASCII identifier safety and Agent tool-call execution compliance.
 *
 * Zero Node built-in imports — safe to import in both Node host and browser client (`lib/client.js`).
 */

export {
  assertNoIssues,
  firstIssueMessage,
  type ValidationIssue,
  type ValidatorPurpose,
} from './types.ts';

export {
  DEFAULT_MIN_PROPORTIONAL_UNITS,
  DEFAULT_PROPORTIONAL_RATIO,
  DEFAULT_SPEAKER_PREFIX_PATTERN,
  MAX_CHARACTER_CLAUSE_UNITS,
  MAX_CHARACTER_ENUM_ITEM_UNITS,
  MAX_CHARACTER_SENTENCE_UNITS,
  MAX_SCENE_CLAUSE_UNITS,
  MAX_SCENE_COMMA_CLAUSES,
  MAX_SCENE_SENTENCE_UNITS,
  assertConciseProse,
  assertConciseTags,
  assertProportionalLength,
  assertSingleLineLength,
  characterSectionConcisenessPolicy,
  computeProportionalCap,
  countEffectiveUnits,
  countNonWhitespaceChars,
  extractLogicalEntries,
  measureProportionalLength,
  measureSourceUnits,
  normalizeSingleLine,
  previewSnippet,
  sanitizeInlineMarkdown,
  sceneFieldConcisenessPolicy,
  stripSourceSpeakerPrefix,
  validateConciseProse,
  validateConciseTags,
  validateProportionalLength,
  validateSingleLineLength,
  type ConciseTagsOptions,
  type ConcisenessIssueCode,
  type ConcisenessPolicy,
  type LengthMetric,
  type ProportionalLengthMeasurement,
  type ProportionalLengthOptions,
  type SingleLineLengthOptions,
} from './conciseness.ts';

export {
  ALL_METADATA_LEAK_CATEGORIES,
  DEFAULT_LEAK_CATEGORIES,
  METADATA_LEAK_PATTERNS,
  STRICT_NARRATIVE_LEAK_CATEGORIES,
  assertNoMetadataLeak,
  firstMetadataLeakMessage,
  stripLeadingYamlFrontmatter,
  stripMetadataLeaks,
  validateNoMetadataLeak,
  type MetadataLeakCategory,
  type MetadataLeakIssue,
  type MetadataLeakOptions,
  type MetadataStripOptions,
} from './metadata-leak.ts';

export {
  assertSafeIdentifier,
  hasCalledAnyTool,
  validateRequiredToolCalls,
  validateSafeIdentifier,
  type AgentEventLike,
  type IdentifierSafetyIssue,
  type IdentifierSafetyIssueCode,
  type IdentifierSafetyMode,
  type RequiredToolCallsOptions,
  type SafeIdentifierOptions,
} from './identifier-safety.ts';
