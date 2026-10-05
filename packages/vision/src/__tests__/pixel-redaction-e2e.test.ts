// ─── packages/vision/src/__tests__/pixel-redaction-e2e.test.ts ───
import { describe, it, expect } from 'vitest';
import { existsSync } from 'fs';
import { resolveModelPath, loadModel } from '../model-loader.js';
import { ULTRAFACE_RFB_320 } from '../model-registry.js';
import { detectAndRedactFaces } from '../face-detector.js';
import { createSyntheticFaceFixture, encodeRgbaToBmp, encodeBmpToDataUrl } from '../image.js';
import { verifyEgressPayload } from '@sih26171/privacy';

describe('End-to-End Local Face Detection & Pixel Redaction Pipeline', () => {
  it('should detect face on synthetic fixture, apply local pixel mask, and pass egress verification', async () => {
    const modelPath = resolveModelPath('version-RFB-320.onnx');
    if (!existsSync(modelPath)) {
      // Model not downloaded in this test environment — skip gracefully
      return;
    }

    // 1. Create synthetic fixture image with centered face and canary secret
    const canarySecret = 'CANARY_SENSITIVE_FACE_METADATA_SECRET_7788';
    const fixture = createSyntheticFaceFixture({
      width: 320,
      height: 240,
      canarySecret,
      faceCount: 1,
    });

    expect(fixture.width).toBe(320);
    expect(fixture.height).toBe(240);
    expect(fixture.annotations).toHaveLength(1);

    // 2. Load local UltraFace ONNX model (WASM)
    const loadResult = await loadModel(ULTRAFACE_RFB_320, 'wasm', modelPath);
    expect(loadResult.success).toBe(true);
    expect(loadResult.session).toBeDefined();

    if (!loadResult.session) return;

    // 3. Run complete detect & redact pipeline
    const pipelineResult = await detectAndRedactFaces(
      loadResult.session,
      fixture.rgba,
      fixture.width,
      fixture.height,
      {
        confidenceThreshold: 0.7,
        paddingRatio: 0.1,
        paddingPx: 4,
        maskColor: { r: 24, g: 24, b: 27, a: 255 },
      },
    );

    // 4. Assert detection results
    expect(pipelineResult.detections.length).toBeGreaterThanOrEqual(1);
    expect(pipelineResult.detections[0].confidence).toBeGreaterThan(0.9);
    expect(pipelineResult.rawPixelsRetained).toBe(false);

    // 5. Assert redaction results
    const redaction = pipelineResult.redactionResult;
    expect(redaction.rawPixelsRetained).toBe(false);
    expect(redaction.regions.length).toBeGreaterThanOrEqual(1);
    expect(redaction.pixelsChanged).toBeGreaterThan(500); // Face region was modified
    expect(redaction.sensitivePixelsCovered).toBeGreaterThan(500);

    // 6. Verify center pixel of face in redacted buffer is now the solid mask color [24, 24, 27, 255]
    const centerX = 160;
    const centerY = 120;
    const centerOffset = (centerY * 320 + centerX) * 4;
    expect(redaction.redactedRgba[centerOffset + 0]).toBe(24);
    expect(redaction.redactedRgba[centerOffset + 1]).toBe(24);
    expect(redaction.redactedRgba[centerOffset + 2]).toBe(27);
    expect(redaction.redactedRgba[centerOffset + 3]).toBe(255);

    // 7. Verify background corner pixel [0, 0] outside the face is NOT changed
    expect(redaction.redactedRgba[0]).toBe(210); // original background gray
    expect(redaction.redactedRgba[1]).toBe(210);
    expect(redaction.redactedRgba[2]).toBe(210);

    // 8. Generate safe redacted BMP data URL
    const bmpBytes = encodeRgbaToBmp(redaction.redactedRgba, 320, 240);
    const redactedDataUrl = encodeBmpToDataUrl(bmpBytes);
    expect(redactedDataUrl.startsWith('data:image/bmp;base64,')).toBe(true);

    // 9. Construct outgoing planner payload and run strict privacy egress verification
    const outgoingPlannerPayload = JSON.stringify({
      task_id: 'task_001',
      action: 'observe',
      redacted_visual_thumbnail: redactedDataUrl,
      raw_pixels_sent: false,
      detections_count: pipelineResult.detections.length,
      redacted_regions: redaction.regions,
    });

    // Verify egress payload has no canaries or raw secrets
    const egressCheck = verifyEgressPayload({
      serializedPayload: outgoingPlannerPayload,
      canarySecrets: [canarySecret],
      forbiddenHashes: [fixture.sha256], // raw unredacted pixel hash must NOT be in payload
      rawPixelsSent: false,
    });

    expect(egressCheck.allowed).toBe(true);
    expect(egressCheck.passed).toBe(true);
    expect(egressCheck.canariesDetected).toHaveLength(0);
    expect(egressCheck.rawPixelsDetected).toBe(false);

    // Dispose session
    await loadResult.session.dispose();
  });
});
