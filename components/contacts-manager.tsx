'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Virtuoso } from 'react-virtuoso';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { toast } from 'sonner';
import type { Contact, ContactGroup } from '@/lib/types';
import { DEFAULT_ACCENT_HEX, getActiveAccentHex } from '@/lib/theme-colors';
import { UserPlus, Edit2, Trash2, Mail, Phone, FileText, X, Download, Upload, Users, Plus } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { SettingsSectionEmpty, SettingsSectionError, SettingsSectionLoading } from '@/components/settings/settings-section-state';

async function getContacts(): Promise<Contact[]> {
  const res = await fetch('/api/contacts');
  if (!res.ok) {
    throw new Error('Failed to load contacts');
  }
  return res.json();
}

async function getContactGroups(): Promise<ContactGroup[]> {
  const res = await fetch('/api/contacts/groups');
  if (!res.ok) {
    throw new Error('Failed to load contact groups');
  }
  return res.json();
}

async function createContactGroup(group: { name: string; color?: string }): Promise<ContactGroup> {
  const res = await fetch('/api/contacts/groups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(group),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Failed to create group');
  }
  return res.json();
}

async function updateContactGroup(id: string, group: { name?: string; color?: string; contactIds?: string[] }): Promise<ContactGroup> {
  const res = await fetch(`/api/contacts/groups/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(group),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Failed to update group');
  }
  return res.json();
}

async function deleteContactGroup(id: string): Promise<void> {
  const res = await fetch(`/api/contacts/groups/${id}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Failed to delete group');
  }
}

async function createContact(contact: { email: string; name?: string; phone?: string; notes?: string }): Promise<Contact> {
  const res = await fetch('/api/contacts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(contact),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Failed to create contact');
  }
  return res.json();
}

async function updateContact(id: string, contact: { email?: string; name?: string; phone?: string; notes?: string }): Promise<Contact> {
  const res = await fetch(`/api/contacts/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(contact),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Failed to update contact');
  }
  return res.json();
}

async function deleteContact(id: string): Promise<void> {
  const res = await fetch(`/api/contacts/${id}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Failed to delete contact');
  }
}

async function exportContacts(format: 'vcard' | 'csv'): Promise<void> {
  const res = await fetch(`/api/contacts/export?format=${format}`);
  if (!res.ok) {
    throw new Error('Failed to export contacts');
  }
  const blob = await res.blob();
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `contacts_${Date.now()}.${format === 'vcard' ? 'vcf' : 'csv'}`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.URL.revokeObjectURL(url);
}

async function importContacts(content: string, format: 'vcard' | 'csv'): Promise<{ imported: number; skipped: number; rejected: number; total: number }> {
  const res = await fetch('/api/contacts/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, format }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Failed to import contacts');
  }
  return res.json();
}

export function ContactsManager() {
  const t = useTranslations('settings.contacts');
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [isImportDialogOpen, setIsImportDialogOpen] = useState(false);
  const [editingContact, setEditingContact] = useState<Contact | null>(null);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [notes, setNotes] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importFormat, setImportFormat] = useState<'vcard' | 'csv'>('vcard');
  const [isGroupDialogOpen, setIsGroupDialogOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState<ContactGroup | null>(null);
  const [groupName, setGroupName] = useState('');
  const [groupColor, setGroupColor] = useState(DEFAULT_ACCENT_HEX);
  const [groupColorInput, setGroupColorInput] = useState(DEFAULT_ACCENT_HEX);
  const [selectedGroupContactIds, setSelectedGroupContactIds] = useState<string[]>([]);

  const queryClient = useQueryClient();

  const { data: contacts = [], isLoading, error, refetch } = useQuery({
    queryKey: ['contacts'],
    queryFn: getContacts,
  });

  const { data: groups = [] } = useQuery({
    queryKey: ['contact-groups'],
    queryFn: getContactGroups,
  });

  const createMutation = useMutation({
    mutationFn: createContact,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['contacts'] });
      setIsDialogOpen(false);
      resetForm();
      toast.success(t('createSuccess'));
    },
    onError: (error: Error) => {
      toast.error(t('createError'));
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, contact }: { id: string; contact: { email?: string; name?: string; phone?: string; notes?: string } }) =>
      updateContact(id, contact),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['contacts'] });
      setIsDialogOpen(false);
      resetForm();
      toast.success(t('updateSuccess'));
    },
    onError: (error: Error) => {
      toast.error(t('updateError'));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: deleteContact,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['contacts'] });
      toast.success(t('deleteSuccess'));
    },
    onError: (error: Error) => {
      toast.error(t('deleteError'));
    },
  });

  const exportMutation = useMutation({
    mutationFn: exportContacts,
    onSuccess: (_, format) => {
      toast.success(t('exportSuccess', { format: format === 'vcard' ? 'vCard' : 'CSV' }));
    },
    onError: (error: Error) => {
      toast.error(t('exportError'));
    },
  });

  const importMutation = useMutation({
    mutationFn: ({ content, format }: { content: string; format: 'vcard' | 'csv' }) =>
      importContacts(content, format),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['contacts'] });
      if (result.skipped > 0) {
        toast.success(t('importPartial', { imported: result.imported, skipped: result.skipped }));
      } else {
        toast.success(t('importSuccess', { count: result.imported }));
      }
      if (result.rejected > 0) {
        toast.warning(t('importRejected', { count: result.rejected }));
      }
      setIsImportDialogOpen(false);
      setImportFile(null);
    },
    onError: (error: Error) => {
      toast.error(t('importError'));
    },
  });

  const createGroupMutation = useMutation({
    mutationFn: createContactGroup,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['contact-groups'] });
      setIsGroupDialogOpen(false);
      resetGroupForm();
      toast.success(t('groupCreateSuccess'));
    },
    onError: (error: Error) => {
      toast.error(t('groupCreateError'));
    },
  });

  const updateGroupMutation = useMutation({
    mutationFn: ({ id, group }: { id: string; group: { name?: string; color?: string; contactIds?: string[] } }) =>
      updateContactGroup(id, group),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['contact-groups'] });
      queryClient.invalidateQueries({ queryKey: ['contacts'] });
      setIsGroupDialogOpen(false);
      resetGroupForm();
      toast.success(t('groupUpdateSuccess'));
    },
    onError: (error: Error) => {
      toast.error(t('groupUpdateError'));
    },
  });

  const deleteGroupMutation = useMutation({
    mutationFn: deleteContactGroup,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['contact-groups'] });
      queryClient.invalidateQueries({ queryKey: ['contacts'] });
      toast.success(t('groupDeleteSuccess'));
    },
    onError: (error: Error) => {
      toast.error(t('groupDeleteError'));
    },
  });

  const resetGroupForm = () => {
    const defaultColor = getActiveAccentHex();
    setGroupName('');
    setGroupColor(defaultColor);
    setGroupColorInput(defaultColor);
    setSelectedGroupContactIds([]);
    setEditingGroup(null);
  };

  const handleOpenGroupDialog = (group?: ContactGroup) => {
    if (group) {
      const color = group.color || getActiveAccentHex();
      setEditingGroup(group);
      setGroupName(group.name);
      setGroupColor(color);
      setGroupColorInput(color);
      const groupContacts = contacts.filter((c) => c.groups?.includes(group.id));
      setSelectedGroupContactIds(groupContacts.map((c) => c.id));
    } else {
      resetGroupForm();
    }
    setIsGroupDialogOpen(true);
  };

  const handleGroupSubmit = () => {
    if (!groupName.trim()) {
      toast.error(t('groupNameRequired'));
      return;
    }

    const validColor = /^#[0-9A-Fa-f]{6}$/.test(groupColorInput)
      ? groupColorInput
      : groupColor;
    if (editingGroup) {
      updateGroupMutation.mutate({
        id: editingGroup.id,
        group: {
          name: groupName.trim(),
          color: validColor,
          contactIds: selectedGroupContactIds,
        },
      });
    } else {
      createGroupMutation.mutate({
        name: groupName.trim(),
        color: validColor,
      });
    }
  };

  const resetForm = () => {
    setEmail('');
    setName('');
    setPhone('');
    setNotes('');
    setEditingContact(null);
  };

  const handleOpenDialog = (contact?: Contact) => {
    if (contact) {
      setEditingContact(contact);
      setEmail(contact.email);
      setName(contact.name || '');
      setPhone(contact.phone || '');
      setNotes(contact.notes || '');
    } else {
      resetForm();
    }
    setIsDialogOpen(true);
  };

  const handleCloseDialog = () => {
    setIsDialogOpen(false);
    resetForm();
  };

  const handleSubmit = () => {
    if (!email.trim()) {
      toast.error(t('emailRequired'));
      return;
    }

    const contactData = {
      email: email.trim(),
      name: name.trim() || undefined,
      phone: phone.trim() || undefined,
      notes: notes.trim() || undefined,
    };

    if (editingContact) {
      updateMutation.mutate({ id: editingContact.id, contact: contactData });
    } else {
      createMutation.mutate(contactData);
    }
  };

  const filteredContacts = contacts.filter((contact) => {
    if (!searchQuery) return true;
    const query = searchQuery.toLowerCase();
    return (
      contact.email.toLowerCase().includes(query) ||
      contact.name?.toLowerCase().includes(query) ||
      contact.phone?.toLowerCase().includes(query)
    );
  });

  const handleImportFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    
    const fileName = file.name.toLowerCase();
    if (fileName.endsWith('.vcf')) {
      setImportFormat('vcard');
    } else if (fileName.endsWith('.csv')) {
      setImportFormat('csv');
    } else {
      toast.error(t('unsupportedImport'));
      return;
    }
    
    setImportFile(file);
  };

  const handleImport = () => {
    if (!importFile) {
      toast.error(t('importFileRequired'));
      return;
    }

    const reader = new FileReader();
    reader.onload = (e) => {
      const content = e.target?.result as string;
      importMutation.mutate({ content, format: importFormat });
    };
    reader.onerror = () => {
      toast.error(t('fileReadError'));
    };
    reader.readAsText(importFile);
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-semibold">{t('heading')}</h2>
        <div className="flex items-center gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm">
                <Download className="h-4 w-4 mr-2" />
                {t('export')}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onClick={() => exportMutation.mutate('vcard')}
                disabled={exportMutation.isPending}
              >
                {t('exportVcard')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => exportMutation.mutate('csv')}
                disabled={exportMutation.isPending}
              >
                {t('exportCsv')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button variant="outline" size="sm" onClick={() => setIsImportDialogOpen(true)}>
            <Upload className="h-4 w-4 mr-2" />
            {t('import')}
          </Button>
          <Button variant="outline" size="sm" onClick={() => handleOpenGroupDialog()}>
            <Users className="h-4 w-4 mr-2" />
            {t('groups')}
          </Button>
          <Button onClick={() => handleOpenDialog()} size="sm">
            <UserPlus className="h-4 w-4 mr-2" />
            {t('add')}
          </Button>
        </div>
      </div>

      {groups.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">{t('groupsHeading')}</h3>
          <div className="flex flex-wrap gap-2">
            {groups.map((group) => {
              const groupContacts = contacts.filter((c) => c.groups?.includes(group.id));
              return (
                <div
                  key={group.id}
                  className="flex items-center gap-2 rounded-md border bg-card px-3 py-2"
                >
                  <div
                    className="w-3 h-3 rounded-full"
                    style={{ backgroundColor: group.color || DEFAULT_ACCENT_HEX }}
                  />
                  <span className="text-sm font-medium">{group.name}</span>
                  <span className="text-xs text-muted-foreground">({groupContacts.length})</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => handleOpenGroupDialog(group)}
                    className="h-6 w-6 p-0"
                  >
                    <Edit2 className="h-3 w-3" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      if (confirm(t('groupDeleteConfirm', { name: group.name }))) {
                        deleteGroupMutation.mutate(group.id);
                      }
                    }}
                    className="h-6 w-6 p-0"
                  >
                    <Trash2 className="h-3 w-3" />
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="space-y-4">
        <Input
          placeholder={t('searchPlaceholder')}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
        />

        {isLoading && <SettingsSectionLoading label={t('loading')} />}

        {!isLoading && error && <SettingsSectionError title={t('loadError')} description={t('loadErrorDescription')} retryLabel={t('retry')} onRetry={() => void refetch()} />}

        {!isLoading && !error && filteredContacts.length === 0 && <SettingsSectionEmpty>{searchQuery ? t('notFound') : t('empty')}</SettingsSectionEmpty>}

        {!isLoading && !error && filteredContacts.length > 0 && (
          <div className="h-[60vh] min-h-[320px]">
            <Virtuoso
              style={{ height: '100%' }}
              data={filteredContacts}
              computeItemKey={(_index, contact) => contact.id}
              itemContent={(_index, contact) => (
              <div className="mb-2 flex items-center justify-between rounded-md border bg-card p-3">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    {contact.name ? (
                      <div className="font-medium truncate">{contact.name}</div>
                    ) : null}
                    <div className="text-sm text-muted-foreground truncate flex items-center gap-1">
                      <Mail className="h-3 w-3" />
                      {contact.email}
                    </div>
                  </div>
                  {contact.phone && (
                    <div className="text-sm text-muted-foreground flex items-center gap-1 mt-1">
                      <Phone className="h-3 w-3" />
                      {contact.phone}
                    </div>
                  )}
                  {contact.notes && (
                    <div className="text-sm text-muted-foreground flex items-center gap-1 mt-1">
                      <FileText className="h-3 w-3" />
                      <span className="truncate">{contact.notes}</span>
                    </div>
                  )}
                  {contact.groups && contact.groups.length > 0 && (
                    <div className="flex flex-wrap gap-1 mt-1">
                      {contact.groups.map((groupId) => {
                        const group = groups.find((g) => g.id === groupId);
                        if (!group) return null;
                        return (
                          <span
                            key={groupId}
                            className="inline-flex items-center px-1.5 py-0.5 rounded text-xs"
                            style={{
                              backgroundColor: `${group.color || DEFAULT_ACCENT_HEX}20`,
                              color: group.color || DEFAULT_ACCENT_HEX,
                            }}
                          >
                            {group.name}
                          </span>
                        );
                      })}
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => handleOpenDialog(contact)}
                  >
                    <Edit2 className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      if (confirm(t('deleteConfirm', { email: contact.email }))) {
                        deleteMutation.mutate(contact.id);
                      }
                    }}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              </div>
              )}
            />
          </div>
        )}
      </div>

      <Dialog open={isDialogOpen} onOpenChange={handleCloseDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editingContact ? t('editTitle') : t('newTitle')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <label htmlFor="contact-email" className="text-sm font-medium">{t('emailRequiredLabel')}</label>
              <Input
                id="contact-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="email@example.com"
              />
            </div>
            <div>
              <label className="text-sm font-medium">{t('name')}</label>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('namePlaceholder')}
              />
            </div>
            <div>
              <label className="text-sm font-medium">{t('phone')}</label>
              <Input
                type="tel"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="+7 (999) 123-45-67"
              />
            </div>
            <div>
              <label className="text-sm font-medium">{t('notes')}</label>
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder={t('notesPlaceholder')}
                className="min-h-[80px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={handleCloseDialog}>
              {t('cancel')}
            </Button>
            <Button
              onClick={handleSubmit}
              disabled={createMutation.isPending || updateMutation.isPending}
            >
              {createMutation.isPending || updateMutation.isPending
                ? t('saving')
                : editingContact
                  ? t('save')
                  : t('create')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={isImportDialogOpen} onOpenChange={setIsImportDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('importTitle')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <label className="text-sm font-medium mb-2 block">{t('importFile')}</label>
              <input
                type="file"
                accept=".vcf,.csv"
                onChange={handleImportFile}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              />
              <p className="text-xs text-muted-foreground mt-1">
                {t('importHelp')}
              </p>
            </div>
            {importFile && (
              <div className="rounded-md border bg-muted/30 p-3">
                <div className="flex items-center gap-2">
                  <FileText className="h-4 w-4 text-muted-foreground" />
                  <span className="text-sm">{importFile.name}</span>
                  <span className="text-xs text-muted-foreground">
                    ({(importFile.size / 1024).toFixed(1)} KB)
                  </span>
                </div>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsImportDialogOpen(false)}>
              {t('cancel')}
            </Button>
            <Button
              onClick={handleImport}
              disabled={importMutation.isPending || !importFile}
            >
              {importMutation.isPending ? t('importing') : t('import')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={isGroupDialogOpen} onOpenChange={setIsGroupDialogOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{editingGroup ? t('groupEditTitle') : t('groupNewTitle')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <label className="text-sm font-medium">{t('groupName')}</label>
              <Input
                value={groupName}
                onChange={(e) => setGroupName(e.target.value)}
                placeholder={t('groupNamePlaceholder')}
                className="mt-1"
              />
            </div>
            <div>
              <label className="text-sm font-medium">{t('color')}</label>
              <div className="mt-2 flex items-center gap-2">
                <input
                  type="color"
                  value={groupColor}
                  onChange={(e) => {
                    setGroupColor(e.target.value);
                    setGroupColorInput(e.target.value);
                  }}
                  className="h-10 w-20 rounded border cursor-pointer"
                />
                <Input
                  type="text"
                  value={groupColorInput}
                  onChange={(e) => {
                    const value = e.target.value;
                    setGroupColorInput(value);
                    if (/^#[0-9A-Fa-f]{6}$/.test(value)) {
                      setGroupColor(value);
                    }
                  }}
                  placeholder={DEFAULT_ACCENT_HEX}
                  className="flex-1"
                />
              </div>
            </div>
            {editingGroup && (
              <div>
                <label className="text-sm font-medium mb-2 block">{t('groupContacts')}</label>
                <div className="border rounded-md p-3 max-h-[300px] overflow-y-auto">
                  {contacts.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{t('empty')}</p>
                  ) : (
                    <div className="space-y-2">
                      {contacts.map((contact) => (
                        <div key={contact.id} className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={selectedGroupContactIds.includes(contact.id)}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setSelectedGroupContactIds([...selectedGroupContactIds, contact.id]);
                              } else {
                                setSelectedGroupContactIds(selectedGroupContactIds.filter((id) => id !== contact.id));
                              }
                            }}
                            className="h-4 w-4"
                          />
                          <span className="text-sm">
                            {contact.name || contact.email}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsGroupDialogOpen(false)}>
              {t('cancel')}
            </Button>
            <Button
              onClick={handleGroupSubmit}
              disabled={createGroupMutation.isPending || updateGroupMutation.isPending}
            >
              {createGroupMutation.isPending || updateGroupMutation.isPending
                ? t('saving')
                : editingGroup
                  ? t('save')
                  : t('create')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
