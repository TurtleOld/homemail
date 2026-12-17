/**
 * Mailbox quota block.
 *
 * The block shows used and available storage of the mailbox, warns when the
 * limit is close, and renders nothing when the server reports no quota.
 */

import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MailboxQuota } from '@/components/mailbox-quota';

const QUOTA_MESSAGES: Record<string, string> = {
  label: 'Mailbox storage',
  usedOf: '{used} of {limit}',
  available: '{available} available',
  almostFull: 'Almost full',
};

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) => {
    const template = QUOTA_MESSAGES[key] ?? key;
    return template.replace(/\{(\w+)\}/g, (_match, name: string) =>
      String(values?.[name] ?? '')
    );
  },
}));

describe('MailboxQuota', () => {
  it('shows used and available mailbox storage', () => {
    const used = 512 * 1024 * 1024;
    const hardLimit = 1024 * 1024 * 1024;

    render(<MailboxQuota quota={{ used, hardLimit }} />);

    expect(screen.getByText('Mailbox storage')).toBeInTheDocument();
    expect(screen.getByText('512 MB of 1 GB')).toBeInTheDocument();
    expect(screen.getByText('512 MB available')).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('warns when the mailbox approaches the limit', () => {
    render(<MailboxQuota quota={{ used: 900, hardLimit: 1000, warnLimit: 800 }} />);

    const warning = screen.getByRole('status');
    expect(warning).toHaveTextContent('Almost full');
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '90');
  });

  it('renders nothing when the account has no quota', () => {
    const { container, rerender } = render(<MailboxQuota quota={null} />);
    expect(container).toBeEmptyDOMElement();

    rerender(<MailboxQuota quota={undefined} />);
    expect(container).toBeEmptyDOMElement();

    rerender(<MailboxQuota quota={{ used: 0, hardLimit: 0 }} />);
    expect(container).toBeEmptyDOMElement();
  });
});
