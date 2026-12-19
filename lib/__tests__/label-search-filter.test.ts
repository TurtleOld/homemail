import { describe, expect, it } from 'vitest';
import { FilterQueryParser } from '@/lib/filter-parser';
import { convertFilterToJMAP } from '@/lib/filter-to-jmap';
import { resolveLabelFilterGroup } from '@/lib/label-store';

describe('label search filters', () => {
  it('maps a tag predicate onto a server-side hasKeyword filter', () => {
    const parsed = FilterQueryParser.parse('tag:Work');

    expect(parsed.filterGroup).toEqual({
      logic: 'AND',
      conditions: [
        { field: 'tags', operator: 'contains', value: 'Work', caseSensitive: false },
      ],
    });
    expect(convertFilterToJMAP(parsed.filterGroup, parsed.quickFilter)).toEqual({
      hasKeyword: '$label_work',
    });
  });

  it('treats a contains condition with several labels as any-of', () => {
    expect(
      convertFilterToJMAP({
        logic: 'AND',
        conditions: [
          { field: 'tags', operator: 'contains', value: ['Work', 'Urgent'], caseSensitive: false },
        ],
      }),
    ).toEqual({
      operator: 'OR',
      conditions: [{ hasKeyword: '$label_work' }, { hasKeyword: '$label_urgent' }],
    });
  });

  it('maps a negated tag predicate onto notKeyword', () => {
    const parsed = FilterQueryParser.parse('-tag:Work,Urgent');

    expect(convertFilterToJMAP(parsed.filterGroup, parsed.quickFilter)).toEqual({
      operator: 'AND',
      conditions: [
        { notKeyword: '$label_work' },
        { notKeyword: '$label_urgent' },
      ],
    });
  });

  it('drops symbolic tag values that produce no usable keyword', () => {
    expect(
      convertFilterToJMAP({
        logic: 'AND',
        conditions: [
          { field: 'tags', operator: 'contains', value: '!!!' },
          { field: 'tags', operator: 'contains', value: 'Work' },
        ],
      }),
    ).toEqual({ hasKeyword: '$label_work' });
    expect(
      convertFilterToJMAP({
        logic: 'AND',
        conditions: [{ field: 'tags', operator: 'contains', value: '!!!' }],
      }),
    ).toEqual({});
  });

  it('uses the stored keyword when a tag condition names a label by name', () => {
    const parsed = FilterQueryParser.parse('tag:Работа');
    const labels = [
      {
        id: 'label-1',
        name: 'Работа',
        keyword: '$label_work',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    const resolved = resolveLabelFilterGroup(parsed.filterGroup!, labels);

    expect(convertFilterToJMAP(resolved, parsed.quickFilter)).toEqual({
      hasKeyword: '$label_work',
    });
  });

  it('resolves each entry of a comma-separated tag list to keywords', () => {
    const labels = [
      {
        id: 'label-1',
        name: 'Проекты',
        keyword: '$label_work',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: 'label-2',
        name: 'Срочно',
        keyword: '$label_urgent',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    expect(
      resolveLabelFilterGroup(
        {
          logic: 'AND',
          conditions: [
            { field: 'tags', operator: 'contains', value: 'Проекты, Срочно', caseSensitive: false },
          ],
        },
        labels,
      ),
    ).toEqual({
      logic: 'AND',
      conditions: [
        {
          field: 'tags',
          operator: 'contains',
          value: ['$label_work', '$label_urgent'],
          caseSensitive: false,
        },
      ],
    });
  });

  it('keeps a quoted label whose name contains a comma as one keyword', () => {
    const parsed = FilterQueryParser.parse('tag:"Acme, Inc."');
    const labels = [
      {
        id: 'label-1',
        name: 'Acme, Inc.',
        keyword: '$label_acme_inc',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    const resolved = resolveLabelFilterGroup(parsed.filterGroup!, labels);

    expect(resolved).toEqual({
      logic: 'AND',
      conditions: [
        { field: 'tags', operator: 'equals', value: '$label_acme_inc', caseSensitive: false },
      ],
    });
    expect(convertFilterToJMAP(resolved, parsed.quickFilter)).toEqual({
      hasKeyword: '$label_acme_inc',
    });
  });

  it('maps a comma-separated tag list even when another label has the combined keyword', () => {
    const parsed = FilterQueryParser.parse('tag:"Работа, Срочно"');
    const labels = [
      {
        id: 'label-1',
        name: 'Работа',
        keyword: '$label_work',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: 'label-2',
        name: 'Срочно',
        keyword: '$label_urgent',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: 'label-3',
        name: 'Работа Срочно',
        keyword: '$label_rabota_srochno',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    const resolved = resolveLabelFilterGroup(parsed.filterGroup!, labels);

    expect(convertFilterToJMAP(resolved, parsed.quickFilter)).toEqual({
      operator: 'OR',
      conditions: [{ hasKeyword: '$label_work' }, { hasKeyword: '$label_urgent' }],
    });
  });
});
