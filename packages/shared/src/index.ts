/**
 * @ops/shared — workspace-internal package shared by web, functions, and
 * pdf-renderer.
 *
 * Phase 1: minimal — domain constant + role enum + brand tokens.
 * Phase 2: full Firestore Zod schemas land here.
 */

export * from './constants.js';
export * from './roles.js';
export * from './observationAccess.js';
export * from './reportComponents.js';
export * from './cycle.js';
export * from './observability.js';
export * from './brand.js';
export * from './email/renderEmailShell.js';
export * from './email/personName.js';
export * from './schema/index.js';
export * from './firestoreDefaults.js';
export * from './firestoreQuery.js';
export * from './toDate.js';
export * from './url.js';
export * from './scriptAutoTagOptions.js';
export * from './transcriptSummary.js';
export * from './callableResults.js';
export * from './pdfRender.js';
export * from './componentColors.js';
export * from './scriptTags.js';
