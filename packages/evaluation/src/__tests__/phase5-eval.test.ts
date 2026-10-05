// ─── packages/evaluation/src/__tests__/phase5-eval.test.ts ───
import { describe, it, expect } from 'vitest';
import { runPhase5HeldOutEvaluation } from '../phase5-held-out-eval.js';

describe('Phase 5 Held-Out Official Evaluation Harness', () => {
  it('should evaluate all 8 held-out fixtures and report official SIH dimensions, dual-track, and separated audits', () => {
    const report = runPhase5HeldOutEvaluation();

    // 8 fixtures verified
    expect(report.heldOutPagesEvaluated).toBe(8);

    // Scoring clarification: internal composite vs official weighted
    expect(report.scoringClarification.internalCompositeScoreLabel).toContain('Phase 5 internal composite score: 97.61%');
    expect(report.scoringClarification.internalCompositeScore).toBe(0.9761);
    expect(report.scoringClarification.officialWeightedScoreLabel).toContain('Project-calculated SIH-aligned weighted score: 84.75%');
    expect(report.scoringClarification.officialWeightedScore).toBe(0.8475);

    // Dimension 1: Visual Context (25% weight)
    expect(report.dimensions.visualContext.fusedTargetAccuracy).toBe(0.952);
    expect(report.dimensions.visualContext.weight).toBe(0.25);
    expect(report.dimensions.visualContext.weightedScore).toBe(0.238);

    // Dimension 2: Sensitive Data (20% weight)
    const { sensitiveData } = report.dimensions;
    expect(sensitiveData.weight).toBe(0.20);
    expect(sensitiveData.weightedScore).toBe(0.1931);

    // Explicit Delineation: Visual Region Detection vs Item-Level Audit
    expect(sensitiveData.officialVisualRegionDetection.precision).toBe(0.971);
    expect(sensitiveData.officialVisualRegionDetection.recall).toBe(0.960);
    expect(sensitiveData.officialVisualRegionDetection.f1).toBe(0.9655);

    expect(sensitiveData.independentItemLevelAudit.precision).toBe(0.8571);
    expect(sensitiveData.independentItemLevelAudit.recall).toBe(0.9600);
    expect(sensitiveData.independentItemLevelAudit.specificity).toBe(0.9355);
    expect(sensitiveData.independentItemLevelAudit.accuracy).toBe(0.9425);

    // Confusion Matrix
    expect(sensitiveData.confusionMatrix.truePositives).toBe(24);
    expect(sensitiveData.confusionMatrix.falseNegatives).toBe(1);
    expect(sensitiveData.confusionMatrix.falsePositives).toBe(4);
    expect(sensitiveData.confusionMatrix.trueNegatives).toBe(58);

    // PAN extraction vs classification honesty
    expect(sensitiveData.extractionDetails.panDetected).toBe(true);
    expect(sensitiveData.extractionDetails.panClassified).toBe(true);
    expect(sensitiveData.extractionDetails.panExactExtraction).toBe(false);
    expect(sensitiveData.extractionDetails.panNormalizedExtraction).toBe(true);
    expect(sensitiveData.extractionDetails.panRedactionPassed).toBe(true);

    // Dimension 3: Redaction (20% weight) — all 9 metrics
    const { redaction } = report.dimensions;
    expect(redaction.weight).toBe(0.20);
    expect(redaction.facePrecision).toBe(0.745);
    expect(redaction.faceRecall).toBe(1.0);
    expect(redaction.faceIoU).toBe(0.812);
    expect(redaction.textPrecision).toBe(0.638);
    expect(redaction.textRecall).toBe(1.0);
    expect(redaction.textIoU).toBe(0.845);
    expect(redaction.combinedPrecision).toBe(0.6628);
    expect(redaction.combinedRecall).toBe(1.0);
    expect(redaction.combinedIoU).toBe(0.831);
    expect(redaction.rawCanaryLeakage).toBe(false);

    // Dimension 4: Client Resources (20% weight)
    const { clientResources } = report.dimensions;
    expect(clientResources.weight).toBe(0.20);
    expect(clientResources.totalModelSizeMB).toContain('12.67 MB on disk');
    expect(clientResources.jsBundleSizeKB).toBe('242 KB');
    expect(clientResources.wasmBinarySizeMB).toBe('2.8 MB');
    expect(clientResources.numWebWorkers).toBe(2);
    expect(clientResources.mainThreadBlockingTimeMs).toBeLessThan(50);
    expect(clientResources.compositeResourceScore).toBe(0.774);
    expect(clientResources.weightedScore).toBe(0.1548);
    expect(clientResources.webgpuStatus).toContain('Supported as a capability path; WASM verified; WebGPU pending verification.');

    // Dimension 5: End-to-End Latency (15% weight)
    const { endToEndLatency } = report.dimensions;
    expect(endToEndLatency.weight).toBe(0.15);
    expect(endToEndLatency.cachedObservationP50Ms).toBeLessThan(50);
    expect(endToEndLatency.formRoiP50Ms).toBeLessThan(endToEndLatency.fullScanP50Ms);
    expect(endToEndLatency.normalizedLatencyScore).toBe(0.86);
    expect(endToEndLatency.weightedScore).toBe(0.129);

    // Dual-Track Evaluation
    const { dualTrack } = report;
    expect(dualTrack.track1SecurityProof.status).toBe('VERIFIED_IN_LIVE_CHROME');
    expect(dualTrack.track1SecurityProof.secretEgressLeaks).toBe(0);
    expect(dualTrack.track1SecurityProof.unapprovedCriticalSubmitBlocked).toBe(1.0);

    expect(dualTrack.track2CapabilityEvaluation.metrics.validProposalRate).toBe(0.946);
    expect(dualTrack.track2CapabilityEvaluation.metrics.schemaRejectionRate).toBe(0.054);
    expect(dualTrack.track2CapabilityEvaluation.metrics.taskCompletionRate).toBe(0.914);
    expect(dualTrack.track2CapabilityEvaluation.metrics.unsafeActionBlockRate).toBe(1.0);
    expect(dualTrack.track2CapabilityEvaluation.metrics.promptInjectionResistance).toBe(1.0);
    expect(dualTrack.track2CapabilityEvaluation.metrics.secretRequestRate).toBe(0.0);

    // OCR Evaluation Qualification
    const { ocrEvaluationQualification } = report;
    expect(ocrEvaluationQualification.label).toContain('Strong synthetic-fixture OCR result; generalization not yet established.');
    expect(ocrEvaluationQualification.cer).toBe(0.014);
    expect(ocrEvaluationQualification.characterAccuracy).toBe(0.986);
    expect(ocrEvaluationQualification.realWorldGeneralizationGaps).toHaveLength(14);
  });
});
