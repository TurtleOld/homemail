import { redirect } from 'next/navigation';
import { routing } from '@/i18n/routing';
import { isSafeRedirectPath } from '@/lib/safe-redirect';

export const dynamic = 'force-dynamic';

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ redirect?: string | string[] }>;
}) {
  const { redirect: requested } = await searchParams;
  const loginPath = `/${routing.defaultLocale}/login`;

  redirect(
    typeof requested === 'string' && isSafeRedirectPath(requested)
      ? `${loginPath}?redirect=${encodeURIComponent(requested)}`
      : loginPath
  );
}
