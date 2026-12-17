import {WORKFLOW_CONDITION_OPERATORS} from '@plunk/shared';
import {describe, expect, it} from 'vitest';

import {campaignPayload, EMPTY_CAMPAIGN, missingCampaignField} from '../campaignForm';
import {operatorsFor} from '../conditionOperators';
import {emailPayload, EMPTY_EMAIL} from '../emailForm';

describe('Dashboard forms', () => {
  it('requires a topic on create only when topics are enabled', () => {
    const form = {...EMPTY_CAMPAIGN, name: 'Updates', subject: 'News', from: 'news@example.com', body: 'Hello'};
    expect(missingCampaignField(form)).toBeNull();
    expect(missingCampaignField(form, true)).toBe('Please select a topic');
    expect(missingCampaignField({...form, topicId: 'topic'}, true)).toBeNull();
  });

  it('distinguishes the default layout from removing a layout on the wire', () => {
    expect(JSON.parse(JSON.stringify(emailPayload(EMPTY_EMAIL)))).not.toHaveProperty('layoutId');
    expect(emailPayload({...EMPTY_EMAIL, layoutId: null})).toHaveProperty('layoutId', null);
    expect(emailPayload({...EMPTY_EMAIL, layoutId: 'layout'})).toHaveProperty('layoutId', 'layout');
  });

  it('keeps the topic and layout when editing the audience or removing the pacing limit', () => {
    const form = {...EMPTY_CAMPAIGN, topicId: 'topic', layoutId: 'layout', sendsPerHour: 50};
    expect(campaignPayload(form)).toMatchObject({topicId: 'topic', layoutId: 'layout', sendsPerHour: 50});
    expect(campaignPayload({...form, audienceType: 'SEGMENT', segmentId: 'segment', sendsPerHour: null})).toMatchObject(
      {
        topicId: 'topic',
        layoutId: 'layout',
        segmentId: 'segment',
        sendsPerHour: null,
      },
    );
  });

  it('offers list matching in segments and only presence tests for list fields in workflows', () => {
    expect(operatorsFor('array').map(op => op.value)).toEqual([
      'includesAny',
      'includesAll',
      'includesNone',
      'exists',
      'notExists',
    ]);
    expect(operatorsFor('array', WORKFLOW_CONDITION_OPERATORS).map(op => op.value)).toEqual(['exists', 'notExists']);
  });
});
