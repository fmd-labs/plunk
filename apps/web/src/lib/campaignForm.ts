import type {Campaign} from '@plunk/db';
import type {FilterCondition} from '@plunk/shared';

import {EMPTY_EMAIL, type EmailForm, emailFormOf, emailPayload, missingEmailField} from './emailForm';

export interface CampaignForm extends EmailForm {
  topicId?: string;
  sendsPerHour?: number | null;
  audienceType: Campaign['audienceType'];
  /** Only used for a SEGMENT audience. */
  segmentId: string;
  /** Only used for a FILTERED audience, which the API can create but the dashboard can't edit. */
  audienceCondition?: FilterCondition;
}

export const EMPTY_CAMPAIGN: CampaignForm = {...EMPTY_EMAIL, audienceType: 'ALL', segmentId: ''};

export function campaignFormOf(campaign: Campaign): CampaignForm {
  return {
    ...emailFormOf(campaign),
    topicId: campaign.topicId ?? undefined,
    sendsPerHour: campaign.sendsPerHour,
    audienceType: campaign.audienceType,
    segmentId: campaign.segmentId ?? '',
    audienceCondition: (campaign.audienceCondition as FilterCondition | null) ?? undefined,
  };
}

/** The form as the API takes it. */
export function campaignPayload(form: CampaignForm) {
  const {audienceType, segmentId, audienceCondition} = form;
  return {
    ...emailPayload(form),
    topicId: form.topicId,
    sendsPerHour: form.sendsPerHour,
    audienceType,
    segmentId: audienceType === 'SEGMENT' ? segmentId || undefined : undefined,
    audienceCondition: audienceType === 'FILTERED' ? audienceCondition : undefined,
  };
}

/** What still has to be filled in before the campaign can be saved, if anything. */
export function missingCampaignField(form: CampaignForm, topicsEnabled = false): string | null {
  return (
    missingEmailField(form) ??
    (topicsEnabled && !form.topicId ? 'Please select a topic' : null) ??
    (form.audienceType === 'SEGMENT' && !form.segmentId ? 'Please select a segment' : null)
  );
}
