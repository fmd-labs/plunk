import type {TwoFactorSignIn} from '@plunk/types';

/** Where an OAuth sign-in of a user with two-factor authentication goes on to its second step (fork D39). */
export function twoFactorStepUrl(dashboardUri: string, signIn: TwoFactorSignIn): string {
  const methods = Object.entries(signIn.methods)
    .filter(([, on]) => on)
    .map(([method]) => method)
    .join(',');
  return `${dashboardUri}/auth/two-factor?challenge=${encodeURIComponent(signIn.challenge)}&methods=${methods}`;
}
