import type { Observation } from './schema/observation.js';
import type { Rubric } from './schema/rubric.js';
import type { Branding } from './schema/settings.js';
import type { QuestionText } from './schema/workProductQuestion.js';

/** The slice of appSettings.branding the PDF uses. */
export type PdfBranding = Pick<Branding, 'appName' | 'logoUrl' | 'primaryColor'>;

/**
 * Body Cloud Functions POST to the pdf-renderer Cloud Run service. The
 * renderer accepts a looser branding (any field may be missing or null) and
 * falls back to the packaged OPS look.
 */
export interface PdfRenderPayload {
  observation: Observation;
  rubric: Rubric;
  /** Component IDs active for this observation's role/year combo. If empty,
   *  every component in the rubric is included. */
  activeComponentIds: string[];
  /** The observation type's question bank, in display order. The
   *  observation's `workProductAnswers` are matched to these by questionId
   *  and printed under "Planning Responses" / "Reflection Responses" by
   *  phase. Every observation type has questions, Standard included. */
  workProductQuestions?: QuestionText[];
  /** appSettings.branding, so the archived PDF matches the web app and email
   *  branding. Omit to render with the packaged OPS defaults. */
  branding?: PdfBranding;
}
