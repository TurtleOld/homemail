'use client';

import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { useTranslations } from 'next-intl';
import { LoaderCircle, Mail, ShieldCheck } from 'lucide-react';
import { isSafeRedirectPath } from '@/lib/safe-redirect';

/**
 * Sign-in form.
 *
 * Authentication is OAuth 2.1 with PKCE only, so the page hands the browser to
 * the authorization route instead of collecting mailbox credentials itself.
 */
function LoginForm() {
  const [loading, setLoading] = useState(false);
  const requestedRedirect = useSearchParams().get('redirect');
  const t = useTranslations('login');

  /**
   * Start the authorization flow, keeping the page the user was sent away from.
   *
   * The path is only forwarded when it is a relative one; the authorization
   * route validates it again before storing it with the flow.
   */
  const handleOAuthLogin = () => {
    if (loading) return;

    setLoading(true);

    const redirect =
      requestedRedirect && isSafeRedirectPath(requestedRedirect)
        ? `?redirect=${encodeURIComponent(requestedRedirect)}`
        : '';
    window.location.href = `/api/auth/oauth/authorize${redirect}`;
  };

  return (
    <div className="flex min-h-dvh items-center justify-center bg-surface-app px-4 py-8 sm:px-6 lg:px-8">
      <div className="w-full max-w-md space-y-8 rounded-overlay border border-border bg-surface-raised p-6 shadow-overlay sm:p-8 md:p-10">
        <div className="text-center">
          <div className="mx-auto mb-6 flex h-14 w-14 items-center justify-center rounded-overlay bg-primary text-primary-foreground">
            <Mail className="h-7 w-7" aria-hidden="true" />
          </div>

          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            {t('welcomeBack')}
          </h1>
          <p className="mt-3 text-sm leading-6 text-muted-foreground">
            {t('signInDesc')}
          </p>
        </div>

        <div className="space-y-6">
          <Button
            onClick={handleOAuthLogin}
            disabled={loading}
            className="h-control w-full font-semibold shadow-none hover:shadow-none disabled:cursor-not-allowed disabled:opacity-50"
          >
            {loading ? (
              <div className="flex items-center justify-center gap-3">
                <LoaderCircle className="h-5 w-5 animate-spin" aria-hidden="true" />
                <span>{t('redirecting')}</span>
              </div>
            ) : (
              <div className="flex items-center justify-center gap-3">
                <ShieldCheck className="h-5 w-5" aria-hidden="true" />
                <span>{t('signInOAuth')}</span>
              </div>
            )}
          </Button>

          <div className="rounded-control border border-border bg-surface-subtle p-4">
            <div className="flex items-start gap-3">
              <ShieldCheck className="mt-0.5 h-5 w-5 flex-shrink-0 text-primary" aria-hidden="true" />
              <div className="space-y-1 text-sm text-muted-foreground">
                <p className="font-medium text-foreground">{t('oauthInfo')}</p>
                <p>{t('oauthInfoDesc')}</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Sign-in page.
 *
 * The search-param read suspends, so the form sits behind a boundary that shows
 * the loading label while the page is still being rendered.
 */
export default function LoginPage() {
  const t = useTranslations('login');

  return (
    <Suspense
      fallback={
        <div className="flex min-h-dvh items-center justify-center bg-surface-app text-muted-foreground">
          <div role="status">{t('loading')}</div>
        </div>
      }
    >
      <LoginForm />
    </Suspense>
  );
}
