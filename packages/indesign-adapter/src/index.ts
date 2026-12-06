export { itemsFromMeasured, mergePoints, type MeasuredParagraph, type BuildFromMeasuredOptions, type PointSource } from './items.ts';
export { textArea, type Indents, type LineSlot } from './geometry.ts';
export { REQUIRED_SETTINGS, indesignNames, checkParagraph, checkStory, keepsAlignment, ragOnLeft, type RequiredSetting, type SettingIssue, type StoryConditions, type SettingValue } from './settings.ts';
export { compatibilityAlarms, steeringFailed, FlatterSession, hyphenLanguage, knownHyphenLanguage, spaceWidthOf, zoneAndBand, ZONE_MAX_SHARE, BAND_MAX_SHARE, type ApplySettings, type ApplyResult, type ParagraphResult } from './apply.ts';
export type { Port, ParagraphData, ReadLine, TrackingSpan } from './port.ts';
export { paragraphPrint, alignPrints, remapByParagraph, paragraphAt, pairEdited, ownedScope, changedParagraphs, type OwnedRecord } from './paragraph-match.ts';
export { bakeChunks, insertedLength, breakLength, CHUNK_SIZE, type BakeChunks, type BreakWrite, type TrackingWrite } from './bake-chunks.ts';
export { predictSlots, type FlowParagraph, type Narrow } from './flow.ts';
export { paragraphLanguages, languageOf, NO_LANGUAGE, MIXED_LANGUAGES, isNoLanguage, rememberLocale, localeOf, type LanguageRun } from './languages.ts';
// InDesign (UXP) entry points. Importing these outside InDesign is fine; calling them is not.
export { setWholeStory, startWholeStory, type WholeStoryJob, type WholeStoryProgress, type WholeStoryResult, removeFlatter, unfreezeFlatter, isFrozen, hasFixedBreaks, FROZEN_CONDITION, checkSettings, inPoints, setStoryLanguage, storyLanguage, LANGUAGES, settingValue, openPreview, previewUpdate, resetEdited, stripEdited, previewIsStale, looseParagraphs, type PreviewSession, type PreviewReport, type PreviewLine, storedSettings, STORY_LABEL, type Check, type StoryState } from './dom.ts';
export { DomPort, keepBench, closeKeptBench, closeStrayBenches, setBenchOwner, setHiddenDocumentFolder, openHiddenDocument, closeHiddenDocument, keptBenchState, benchLog, type SetLine, asArray, mixedValueStarts, localNames, noneSwatch, readLanguageRuns, removeBands, clearMeasureCache, CONTROL_LAYER, BAND_LAYER, TOOTH_LABEL, PROBE_LABEL } from './dom-port.ts';
export { FlatterUserError, isUserError } from './errors.ts';
export { selfCheck, SELF_CHECK_TEXT, type SelfCheck, type SelfCheckResult } from './selfcheck.ts';
