'use client';

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Contact, ContactGroup } from '@/lib/types';
import { User, Mail, Users } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import { useTranslations } from 'next-intl';

interface ContactAutocompleteProps {
  value: string;
  onChange: (value: string) => void;
  onSelect?: (contact: Contact) => void;
  placeholder?: string;
  className?: string;
  multiple?: boolean;
}

async function searchContacts(query: string): Promise<Contact[]> {
  if (!query || query.length < 1) {
    return [];
  }
  const res = await fetch(`/api/contacts/search?q=${encodeURIComponent(query)}`);
  if (!res.ok) {
    return [];
  }
  return res.json();
}

async function getContacts(): Promise<Contact[]> {
  const res = await fetch('/api/contacts');
  if (!res.ok) {
    return [];
  }
  return res.json();
}

async function getContactGroups(): Promise<ContactGroup[]> {
  const res = await fetch('/api/contacts/groups');
  if (!res.ok) {
    return [];
  }
  return res.json();
}

/**
 * Returns the recipient token the user is currently typing.
 *
 * Args:
 *   value: Full value of the recipient field.
 *   multiple: Whether the field holds a comma-separated list.
 *
 * Returns:
 *   Text after the last comma for a multi-recipient field, otherwise the whole value.
 */
function currentToken(value: string, multiple: boolean): string {
  if (!multiple) return value.trim();
  const parts = value.split(',');
  return (parts[parts.length - 1] ?? '').trim();
}

function completedRecipients(value: string, multiple: boolean): string[] {
  if (!multiple) return [];
  const parts = value.split(',');
  parts.pop();
  return parts.map((part) => part.trim()).filter(Boolean);
}

function extractEmail(entry: string): string {
  const match = entry.match(/<([^>]+)>/);
  return (match ? match[1]! : entry).trim().toLowerCase();
}

function contactEntry(contact: Contact): string {
  return contact.name ? `${contact.name} <${contact.email}>` : contact.email;
}

export function ContactAutocomplete({
  value,
  onChange,
  onSelect,
  placeholder = 'Email',
  className,
  multiple = false,
}: ContactAutocompleteProps) {
  const t = useTranslations('contactAutocomplete');
  const [isOpen, setIsOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const token = currentToken(value, multiple);
  const isGroupQuery = token.startsWith('@');

  const { data: contacts = [], isLoading } = useQuery<Contact[]>({
    queryKey: ['contacts-search', token],
    queryFn: () => searchContacts(token),
    enabled: token.length > 0 && isOpen && !isGroupQuery,
    staleTime: 5000,
  });

  const { data: allContacts = [], isLoading: isContactsLoading } = useQuery<Contact[]>({
    queryKey: ['contacts'],
    queryFn: getContacts,
    enabled: token.length > 0 && isOpen && isGroupQuery,
    staleTime: 5000,
  });

  const { data: groups = [] } = useQuery<ContactGroup[]>({
    queryKey: ['contact-groups'],
    queryFn: getContactGroups,
    staleTime: 60000,
  });

  const matchingGroups = useMemo(() => {
    if (!isGroupQuery) return [];
    const groupName = token.substring(1).toLowerCase();
    return groups.filter((group) => group.name.toLowerCase().startsWith(groupName));
  }, [token, groups, isGroupQuery]);

  const groupContacts = useMemo(() => {
    if (!isGroupQuery) return [];
    return allContacts.filter((contact) =>
      matchingGroups.some((group) => contact.groups?.includes(group.id))
    );
  }, [allContacts, matchingGroups, isGroupQuery]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const newValue = e.target.value;
    onChange(newValue);
    if (newValue.length > 0) {
      setIsOpen(true);
      setHighlightedIndex(-1);
    } else {
      setIsOpen(false);
    }
  };

  const handleInputFocus = () => {
    if (token.length > 0) {
      setIsOpen(true);
    }
  };

  const handleSelect = useCallback((contact: Contact) => {
    const entry = contactEntry(contact);
    if (multiple) {
      const completed = completedRecipients(value, multiple);
      const selectedEmail = contact.email.toLowerCase();
      const alreadyAdded = completed.some((item) => extractEmail(item) === selectedEmail);
      onChange(
        alreadyAdded
          ? completed.join(', ')
          : [...completed, entry].join(', ')
      );
    } else {
      onChange(entry);
    }
    onSelect?.(contact);
    setIsOpen(false);
    inputRef.current?.focus();
  }, [value, onChange, onSelect, multiple]);

  const displayContacts = isGroupQuery ? groupContacts : contacts;
  const showGroupSuggestions = isGroupQuery && matchingGroups.length > 0;
  const showSuggestions =
    isOpen &&
    (displayContacts.length > 0 || showGroupSuggestions) &&
    !isLoading &&
    !(isGroupQuery && isContactsLoading);

  const handleGroupSelect = useCallback((group: ContactGroup) => {
    const members = allContacts.filter((contact) => contact.groups?.includes(group.id));
    if (members.length === 0) {
      return;
    }

    if (multiple) {
      const completed = completedRecipients(value, multiple);
      const existingEmails = new Set(completed.map(extractEmail));
      const additions: string[] = [];

      for (const member of members) {
        const memberEmail = member.email.toLowerCase();
        if (existingEmails.has(memberEmail)) continue;
        existingEmails.add(memberEmail);
        additions.push(contactEntry(member));
      }

      onChange([...completed, ...additions].join(', '));
    } else {
      const firstContact = members[0];
      if (firstContact) {
        onChange(contactEntry(firstContact));
      }
    }
    setIsOpen(false);
    inputRef.current?.focus();
  }, [value, onChange, multiple, allContacts]);

  const groupOptionCount = showGroupSuggestions ? matchingGroups.length : 0;
  const suggestionCount = groupOptionCount + displayContacts.length;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!isOpen || suggestionCount === 0) {
      if (e.key === 'ArrowDown' && token.length > 0) {
        setIsOpen(true);
      }
      return;
    }

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setHighlightedIndex((prev) => (prev < suggestionCount - 1 ? prev + 1 : prev));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setHighlightedIndex((prev) => (prev > 0 ? prev - 1 : -1));
        break;
      case 'Enter':
        e.preventDefault();
        if (highlightedIndex >= 0 && highlightedIndex < suggestionCount) {
          if (highlightedIndex < groupOptionCount) {
            handleGroupSelect(matchingGroups[highlightedIndex]!);
          } else {
            handleSelect(displayContacts[highlightedIndex - groupOptionCount]!);
          }
        }
        break;
      case 'Escape':
        setIsOpen(false);
        setHighlightedIndex(-1);
        break;
    }
  };

  useEffect(() => {
    if (highlightedIndex >= 0 && listRef.current) {
      const item = listRef.current.children[highlightedIndex] as HTMLElement | undefined;
      if (item) {
        item.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
      }
    }
  }, [highlightedIndex]);

  return (
    <div ref={containerRef} className={cn('relative', className)}>
      <Input
        ref={inputRef}
        type="text"
        value={value}
        onChange={handleInputChange}
        onFocus={handleInputFocus}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        className={className}
      />
      {showSuggestions && (
        <div
          ref={listRef}
          className="absolute z-50 w-full mt-1 bg-background border rounded-md shadow-lg max-h-60 overflow-auto"
        >
          {isGroupQuery && showGroupSuggestions && (
            <>
              {matchingGroups.map((group, index) => {
                const groupContactCount = allContacts.filter((contact) =>
                  contact.groups?.includes(group.id)
                ).length;
                return (
                  <button
                    key={group.id}
                    type="button"
                    onClick={() => handleGroupSelect(group)}
                    onMouseEnter={() => setHighlightedIndex(index)}
                    className={cn(
                      'w-full text-left px-3 py-2 flex items-center gap-2 hover:bg-muted transition-colors',
                      highlightedIndex === index && 'bg-muted'
                    )}
                  >
                    <Users className="h-4 w-4 text-muted-foreground" />
                    <div className="flex-1 min-w-0">
                      <div className="font-medium truncate">{group.name}</div>
                      <div className="text-sm text-muted-foreground">
                        {t('contactsCount', { count: groupContactCount })}
                      </div>
                    </div>
                  </button>
                );
              })}
              {displayContacts.length > 0 && <div className="border-t my-1" />}
            </>
          )}
          {displayContacts.map((contact, index) => (
            <button
              key={contact.id}
              type="button"
              onClick={() => handleSelect(contact)}
              onMouseEnter={() => setHighlightedIndex(index + groupOptionCount)}
              className={cn(
                'w-full text-left px-3 py-2 flex items-center gap-2 hover:bg-muted transition-colors',
                highlightedIndex === index + groupOptionCount && 'bg-muted'
              )}
            >
              <div className="flex-shrink-0">
                {contact.name ? (
                  <User className="h-4 w-4 text-muted-foreground" />
                ) : (
                  <Mail className="h-4 w-4 text-muted-foreground" />
                )}
              </div>
              <div className="flex-1 min-w-0">
                {contact.name ? (
                  <>
                    <div className="font-medium truncate">{contact.name}</div>
                    <div className="text-sm text-muted-foreground truncate">{contact.email}</div>
                  </>
                ) : (
                  <div className="truncate">{contact.email}</div>
                )}
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
