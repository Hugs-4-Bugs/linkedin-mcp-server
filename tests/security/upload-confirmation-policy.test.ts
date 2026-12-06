import { describe, expect, it } from 'vitest';
import { MEDIA_UPLOAD_POLICY, UPLOAD_MEDIA_TOOL_SPEC } from '../../src/tools/mediaTools.js';
import { VIDEO_UPLOAD_POLICY, UPLOAD_VIDEO_TOOL_SPEC } from '../../src/tools/videoTools.js';
import { DOCUMENT_UPLOAD_POLICY, UPLOAD_DOCUMENT_TOOL_SPEC } from '../../src/tools/documentTools.js';

describe('external LinkedIn media asset uploads require explicit confirmation', () => {
  it('classifies image, video and document uploads as confirmation-required writes', () => {
    for (const policy of [MEDIA_UPLOAD_POLICY, VIDEO_UPLOAD_POLICY, DOCUMENT_UPLOAD_POLICY]) {
      expect(policy.effects).toBe('write');
      expect(policy.confirmation).toBe('confirmation-required');
      expect(policy.audit).toBe(true);
    }
  });

  it('registers the same confirmation-required policy in all three MCP tool specs', () => {
    for (const spec of [UPLOAD_MEDIA_TOOL_SPEC, UPLOAD_VIDEO_TOOL_SPEC, UPLOAD_DOCUMENT_TOOL_SPEC]) {
      expect(spec.policy.confirmation).toBe('confirmation-required');
      expect(spec.inputSchema.safeParse({}).success).toBe(false);
    }
  });
});
