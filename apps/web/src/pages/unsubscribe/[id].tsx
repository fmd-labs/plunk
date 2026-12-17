import {Button, IconSpinner} from '@plunk/ui';
import {Check, Clock} from 'lucide-react';

import {
  CardFooterNote,
  CardIntro,
  FooterAction,
  InlineError,
  RecipientPage,
  ResultState,
  RichText,
  SnoozePicker,
} from '../../components/list-management/ListManagement';
import {contactStatus} from '../../lib/contactStatus';
import {formatSnoozeDate} from '../../lib/snooze';

export default function Unsubscribe() {
  return (
    <RecipientPage page="unsubscribe">
      {({contact, translator, pending, error, subscribe, unsubscribe, snooze, goTo}) => {
        const topic = contact.topic;
        const values = {projectName: contact.projectName, email: contact.email, topicName: topic?.name ?? ''};
        const unsubscribeAll = topic && (
          <FooterAction onClick={() => void unsubscribe()}>
            {translator.t('pages.unsubscribe.unsubscribeAll')}
          </FooterAction>
        );

        switch (contactStatus(contact)) {
          // Telling someone who asked for a break that they are gone would be wrong.
          case 'snoozed':
            return (
              <>
                <ResultState icon={Clock} title={translator.t('pages.snooze.successTitle')}>
                  <RichText
                    template={translator.t('pages.snooze.successDescription')}
                    values={{...values, date: formatSnoozeDate(contact.snoozedUntil, contact.language)}}
                  />
                </ResultState>
                <CardFooterNote>
                  <FooterAction onClick={() => goTo('subscribe')}>{translator.t('pages.snooze.resume')}</FooterAction>
                </CardFooterNote>
              </>
            );

          case 'unsubscribed':
            return (
              <>
                <ResultState icon={Check} title={translator.t('pages.unsubscribe.successTitle')}>
                  <RichText template={translator.t('pages.unsubscribe.successDescription')} values={values} />
                </ResultState>
                <CardFooterNote>
                  {translator.t('pages.unsubscribe.changedMind')}{' '}
                  <FooterAction onClick={() => goTo('subscribe')}>
                    {translator.t('pages.unsubscribe.subscribeAgain')}
                  </FooterAction>
                </CardFooterNote>
              </>
            );

          case 'subscribed':
            if (topic && !topic.subscribed) {
              return (
                <>
                  <ResultState icon={Check} title={translator.t('pages.unsubscribe.topicSuccessTitle', values)}>
                    <RichText template={translator.t('pages.unsubscribe.topicSuccessDescription')} values={values} />
                  </ResultState>
                  <InlineError message={error} />
                  <CardFooterNote>
                    <div className="flex flex-wrap justify-between gap-2">
                      <FooterAction onClick={() => void subscribe(topic.slug)}>
                        {translator.t('pages.unsubscribe.subscribeAgain')}
                      </FooterAction>
                      {unsubscribeAll}
                    </div>
                  </CardFooterNote>
                </>
              );
            }
            return (
              <>
                <div className="flex flex-col gap-6 p-6 sm:p-8">
                  <CardIntro
                    title={
                      topic
                        ? translator.t('pages.unsubscribe.topicTitle', values)
                        : translator.t('pages.unsubscribe.title')
                    }
                  >
                    <RichText
                      template={translator.t(
                        topic ? 'pages.unsubscribe.topicDescription' : 'pages.unsubscribe.description',
                      )}
                      values={values}
                    />
                  </CardIntro>

                  <InlineError message={error} />

                  <div className="flex flex-col gap-2">
                    {/*
                      Neutral, not red. Unsubscribing is what this recipient came to do, not a mistake to
                      be warned off; painting it as danger is a dark pattern on the one page where the
                      sender's reputation depends on the exit being easy.
                    */}
                    <Button
                      size="lg"
                      className="w-full"
                      disabled={pending !== null}
                      aria-busy={pending === 'unsubscribe' || undefined}
                      onClick={() => void unsubscribe(topic?.slug)}
                    >
                      {pending === 'unsubscribe' && <IconSpinner size="sm" />}
                      {translator.t(
                        pending === 'unsubscribe' ? 'pages.unsubscribe.buttonLoading' : 'pages.unsubscribe.button',
                      )}
                    </Button>

                    <SnoozePicker translator={translator} onSnooze={snooze} disabled={pending !== null} />
                  </div>
                </div>

                <CardFooterNote>
                  <div className="flex flex-wrap justify-between gap-2">
                    <FooterAction onClick={() => goTo('manage')}>
                      {translator.t('pages.unsubscribe.managePreferences')}
                    </FooterAction>
                    {unsubscribeAll}
                  </div>
                </CardFooterNote>
              </>
            );
        }
      }}
    </RecipientPage>
  );
}
