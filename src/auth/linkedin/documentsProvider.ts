/** Dedicated LinkedIn Documents API contracts. Never reuse image URNs or upload inputs. */
import { z } from 'zod';

export const LINKEDIN_DOCUMENTS_ENDPOINT = 'https://api.linkedin.com/rest/documents';
// 10 MiB source cap keeps base64 MCP payloads below the default 16 MiB HTTP body limit.
export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
export const DOCUMENT_READINESS_TOTAL_TIMEOUT_MS = 60_000;
export const DOCUMENT_READINESS_POLL_MS = 1_000;
export const DOCUMENT_READINESS_MAX_POLLS = 10;
export const DOCUMENT_MIME_TYPES = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
} as const;
export type DocumentMimeType = keyof typeof DOCUMENT_MIME_TYPES;
export const DOCUMENT_URN_PATTERN = /^urn:li:document:[A-Za-z0-9_-]+$/;

export const DocumentUploadInputSchema = z.object({
  confirm: z.literal(true),
  mimeType: z.enum(Object.keys(DOCUMENT_MIME_TYPES) as [DocumentMimeType, ...DocumentMimeType[]]),
  sizeBytes: z.number().int().min(1).max(DOCUMENT_MAX_BYTES),
  dataBase64: z.string().min(4).max(Math.ceil(DOCUMENT_MAX_BYTES * 4 / 3) + 8),
  title: z.string().trim().min(1).max(200),
}).strict();
export type DocumentUploadInput = z.infer<typeof DocumentUploadInputSchema>;

export interface DocumentUploadInit {
  documentUrn: string;
  uploadUrl: string;
  uploadUrlExpiresAt: number;
}
export type DocumentStatus = 'WAITING_UPLOAD' | 'PROCESSING' | 'AVAILABLE' | 'PROCESSING_FAILED' | 'UNAVAILABLE';

export interface LinkedInDocumentsProvider {
  initialize(input: { accessToken: string; memberSub: string; mimeType: DocumentMimeType }): Promise<DocumentUploadInit>;
  transfer(input: { accessToken: string; uploadUrl: string; uploadUrlExpiresAt: number; data: Uint8Array; mimeType: DocumentMimeType }): Promise<void>;
  status(input: { accessToken: string; documentUrn: string; timeoutMs?: number }): Promise<DocumentStatus>;
}
