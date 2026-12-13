import { PluginOperationScope } from '@t3tools/contracts';
import * as Schema from 'effect/Schema';
import { createAdoptionMaintenance } from './operator.ts';
import { readAdoptionArtifact } from './operatorInput.ts';

const decodeTarget = Schema.decodeUnknownSync(Schema.fromJsonString(PluginOperationScope));

function fromOperatorEnvironment() {
  const {
    TD_ADOPTION_TARGET, TD_ADOPTION_RUN, TD_ADOPTION_ACTION, TD_ADOPTION_ARTIFACT,
    TD_ADOPTION_APPROVAL_SHA256, TD_ADOPTION_SUMMARY_ID,
  } = process.env;
  try {
    const target = decodeTarget(TD_ADOPTION_TARGET);
    if (!TD_ADOPTION_RUN) throw new Error();
    switch (TD_ADOPTION_ACTION) {
      case 'apply':
      case 'handoff':
        if (!TD_ADOPTION_ARTIFACT || !TD_ADOPTION_APPROVAL_SHA256) throw new Error();
        return createAdoptionMaintenance(target, {
          action: TD_ADOPTION_ACTION, json: readAdoptionArtifact(TD_ADOPTION_ARTIFACT), approvalDigest: TD_ADOPTION_APPROVAL_SHA256,
        }, TD_ADOPTION_RUN);
      case 'inspect':
        return createAdoptionMaintenance(target, { action: 'inspect' }, TD_ADOPTION_RUN);
      case 'verify-lineage':
        if (!TD_ADOPTION_SUMMARY_ID) throw new Error();
        return createAdoptionMaintenance(target, {
          action: 'verify-lineage', summaryId: TD_ADOPTION_SUMMARY_ID,
        }, TD_ADOPTION_RUN);
      default:
        throw new Error();
    }
  } catch {
    throw new Error('Invalid TraceDecay adoption maintenance configuration.');
  }
}

export const { featurePlugin } = fromOperatorEnvironment();
