import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContactAutocomplete } from '@/components/contact-autocomplete';
import type { Contact, ContactGroup } from '@/lib/types';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    key === 'contactsCount' ? `${values?.count} contacts` : key,
}));

const alice: Contact = {
  id: 'contact-alice',
  email: 'alice@example.test',
  name: 'Alice',
  groups: ['group-team'],
  createdAt: new Date(),
  updatedAt: new Date(),
};

const bob: Contact = {
  id: 'contact-bob',
  email: 'bob@example.test',
  name: 'Bob',
  groups: ['group-team'],
  createdAt: new Date(),
  updatedAt: new Date(),
};

const team: ContactGroup = {
  id: 'group-team',
  name: 'Team',
  createdAt: new Date(),
  updatedAt: new Date(),
};

function jsonResponse(body: unknown) {
  return { ok: true, json: async () => body } as unknown as Response;
}

function renderAutocomplete(options: {
  value: string;
  onChange: (value: string) => void;
  contacts?: Contact[];
  groups?: ContactGroup[];
  multiple?: boolean;
}) {
  const contacts = options.contacts ?? [alice, bob];
  const groups = options.groups ?? [team];
  const fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/contacts/groups') return jsonResponse(groups);
    if (url === '/api/contacts') return jsonResponse(contacts);
    if (url.startsWith('/api/contacts/search?')) {
      const query = decodeURIComponent(url.split('q=')[1] ?? '').toLowerCase();
      return jsonResponse(
        contacts.filter(
          (contact) =>
            contact.email.toLowerCase().includes(query) ||
            contact.name?.toLowerCase().includes(query)
        )
      );
    }
    return jsonResponse([]);
  });
  vi.stubGlobal('fetch', fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Wrapper() {
    const [value, setValue] = useState(options.value);
    return (
      <ContactAutocomplete
        value={value}
        onChange={(next) => {
          setValue(next);
          options.onChange(next);
        }}
        multiple={options.multiple}
        placeholder="To"
      />
    );
  }
  render(
    <QueryClientProvider client={queryClient}>
      <Wrapper />
    </QueryClientProvider>
  );
  return fetchMock;
}

describe('ContactAutocomplete', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('searches by the recipient after the last comma and replaces it on select', async () => {
    const onChange = vi.fn();
    const fetchMock = renderAutocomplete({
      value: '',
      onChange,
      multiple: true,
    });
    const input = screen.getByPlaceholderText('To');

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'alice@example.test, bo' } });

    const option = await screen.findByRole('button', { name: /Bob/ });
    expect(
      fetchMock.mock.calls.some(([url]) =>
        String(url).includes(`/api/contacts/search?q=${encodeURIComponent('bo')}`)
      )
    ).toBe(true);

    fireEvent.click(option);

    expect(onChange).toHaveBeenCalledWith(
      'alice@example.test, Bob <bob@example.test>'
    );
  });

  it('does not duplicate a contact that is already in the recipients list', async () => {
    const onChange = vi.fn();
    renderAutocomplete({
      value: 'Bob <bob@example.test>, bob@',
      onChange,
      multiple: true,
    });
    const input = screen.getByPlaceholderText('To');

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'Bob <bob@example.test>, bob@' } });
    const option = await screen.findByRole('button', { name: /Bob/ });
    fireEvent.click(option);

    expect(onChange).toHaveBeenCalledWith('Bob <bob@example.test>');
  });

  it('selects a matching @group with the keyboard and localizes the member count', async () => {
    const onChange = vi.fn();
    renderAutocomplete({
      value: '@te',
      onChange,
      multiple: true,
    });
    const input = screen.getByPlaceholderText('To');

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '@te' } });

    expect(await screen.findByText('2 contacts')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onChange).toHaveBeenCalledWith(
      'Alice <alice@example.test>, Bob <bob@example.test>'
    );
  });

  it('scrolls the highlighted contact past the group divider', async () => {
    renderAutocomplete({
      value: '',
      onChange: vi.fn(),
      multiple: true,
    });
    const input = screen.getByPlaceholderText('To');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '@te' } });

    const aliceOption = await screen.findByRole('button', { name: /Alice/ });
    const scrollIntoView = vi.fn();
    aliceOption.scrollIntoView = scrollIntoView;

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });

    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', behavior: 'smooth' });
  });

  it('expands an @group into the addresses of its members instead of keeping the trigger', async () => {
    const onChange = vi.fn();
    renderAutocomplete({
      value: 'first@example.test, @te',
      onChange,
      multiple: true,
    });
    const input = screen.getByPlaceholderText('To');

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'first@example.test, @te' } });

    const groupOption = await screen.findByRole('button', { name: /Team/ });
    fireEvent.click(groupOption);

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(
        'first@example.test, Alice <alice@example.test>, Bob <bob@example.test>'
      );
    });
  });
});
