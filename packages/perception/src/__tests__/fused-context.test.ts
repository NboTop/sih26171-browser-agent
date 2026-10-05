// ─── packages/perception/src/__tests__/fused-context.test.ts ───
import { describe, it, expect } from 'vitest';
import { createFusedContext, assertPlannerContextSecurity } from '../index.js';
import { TaskTokenManager, type ClassifiedPIIRegion } from '@sih26171/privacy';
import { ReferenceRegistry } from '@sih26171/agent';
import type { DOMElement } from '@sih26171/protocol';
import type { OCRTextRegion, FaceDetection } from '@sih26171/vision';

describe('Fused Multimodal Perception Context', () => {
  it('should assemble a sanitized observation and guarantee zero raw sensitive data leaks', () => {
    const tokenManager = new TaskTokenManager('task_test_99');
    const refRegistry = new ReferenceRegistry();
    refRegistry.startScan();

    const domElements: DOMElement[] = [
      {
        id: 'el_1',
        tag: 'button',
        role: 'button',
        text: 'Submit Application',
        aria_label: null,
        input_type: null,
        value_state: 'empty',
        disabled: false,
        visible: true,
        bbox: { x: 0.1, y: 0.6, w: 0.2, h: 0.08 },
        attributes: { autocomplete: null, data_agent_id: 'el_1' },
      },
      {
        id: 'el_2',
        tag: 'input',
        role: 'textbox',
        text: '',
        aria_label: null,
        input_type: 'password',
        value_state: 'filled',
        disabled: false,
        visible: true,
        bbox: { x: 0.1, y: 0.4, w: 0.3, h: 0.07 },
        attributes: { autocomplete: null, data_agent_id: 'el_2', type: 'password' },
      },
    ];

    const ocrRegions: OCRTextRegion[] = [
      {
        text: 'Public Welcome Portal',
        confidence: 0.99,
        box: { x: 0.1, y: 0.1, width: 0.5, height: 0.05 },
        pixelBox: { x: 64, y: 48, width: 320, height: 24 },
        detConfidence: 0.99,
        recConfidence: 0.99,
      },
      {
        text: 'Email: secret.agent@privacy.gov',
        confidence: 0.98,
        box: { x: 0.1, y: 0.3, width: 0.5, height: 0.05 },
        pixelBox: { x: 64, y: 144, width: 320, height: 24 },
        detConfidence: 0.98,
        recConfidence: 0.98,
      },
    ];

    const emailToken = tokenManager.getOrCreateToken('EMAIL', 'secret.agent@privacy.gov');

    const classifiedPII: ClassifiedPIIRegion[] = [
      {
        category: 'email',
        confidence: 0.98,
        source: 'ocr',
        token: emailToken,
        boundingBox: ocrRegions[1].pixelBox,
        normalizedBox: ocrRegions[1].box,
        reason: 'Email matched',
        ocrRegion: ocrRegions[1],
      },
    ];

    const faces: FaceDetection[] = [
      {
        x: 0.5,
        y: 0.4,
        width: 0.2,
        height: 0.3,
        confidence: 0.95,
      },
    ];

    const redactionResult = {
      redactedRgba: new Uint8Array(640 * 480 * 4),
      width: 640,
      height: 480,
      regions: [
        {
          kind: 'TEXT' as const,
          x: 64,
          y: 144,
          width: 320,
          height: 24,
          confidence: 0.98,
          source: 'OCR' as const,
        },
        {
          kind: 'FACE' as const,
          x: 320,
          y: 192,
          width: 128,
          height: 144,
          confidence: 0.95,
          source: 'LOCAL_MODEL' as const,
        },
      ],
      pixelsChanged: 26112,
      sensitivePixelsCovered: 26112,
      rawPixelsRetained: false as const,
    };

    const fused = createFusedContext({
      taskId: 'task_test_99',
      url: 'https://service.gov.in/portal',
      pageTitle: 'Identity Verification Portal',
      domElements,
      ocrRegions,
      classifiedPII,
      faces,
      redactionResult,
      refRegistry,
      tokenManager,
      redactedImageDataUrl: 'data:image/bmp;base64,REDACTED_BM_DATA',
    });

    // 1. Verify ephemeral references
    expect(fused.actionableElements).toHaveLength(2);
    expect(fused.actionableElements[0].ref).toBe('n_0001');
    expect(fused.actionableElements[0].sanitizedLabel).toBe('Submit Application');

    // 2. Verify password field is sanitized and not exposed
    expect(fused.actionableElements[1].ref).toBe('n_0002');
    expect(fused.actionableElements[1].sanitizedLabel).toBe('[PASSWORD_FIELD]');
    expect(fused.actionableElements[1].hasPII).toBe(true);
    expect(fused.actionableElements[1].piiToken).toBe('[PASSWORD_1]');

    // 3. Verify sensitive OCR text is tokenized
    expect(fused.visualTextRegions).toHaveLength(2);
    expect(fused.visualTextRegions[0].text).toBe('Public Welcome Portal');
    expect(fused.visualTextRegions[0].isSensitive).toBe(false);

    expect(fused.visualTextRegions[1].text).toBe('[EMAIL_1]');
    expect(fused.visualTextRegions[1].isSensitive).toBe(true);
    expect(fused.visualTextRegions[1].token).toBe('[EMAIL_1]');

    // 4. Verify Face tokens
    expect(fused.visualFaces).toHaveLength(1);
    expect(fused.visualFaces[0].token).toBe('[FACE_1]');

    // 5. Verify security assertion passes cleanly
    expect(() => assertPlannerContextSecurity(fused)).not.toThrow();

    // 6. Verify serialization contains zero leaks
    const serialized = JSON.stringify(fused);
    expect(serialized).not.toContain('secret.agent@privacy.gov');
  });

  it('should throw security error if sensitive OCR region is not tokenized', () => {
    const invalidContext: any = {
      visualTextRegions: [
        {
          id: 'ocr_1',
          isSensitive: true,
          text: 'leaked.raw.email@domain.com', // NOT tokenized!
        },
      ],
    };

    expect(() => assertPlannerContextSecurity(invalidContext)).toThrow(/Security Violation/);
  });
});
