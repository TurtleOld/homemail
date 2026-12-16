import { describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import { composeExtensions } from '../compose';

describe('compose editor extensions', () => {
  it('registers each extension name exactly once', () => {
    const editor = new Editor({ extensions: composeExtensions, content: '<p>test</p>' });
    const names = editor.extensionManager.extensions.map((extension) => extension.name);
    editor.destroy();

    expect(names).toEqual(expect.arrayContaining(['link', 'underline', 'codeBlock', 'image']));
    expect(new Set(names).size).toBe(names.length);
  });

  it('keeps inline images and their data-cid marker in the edited document', () => {
    const editor = new Editor({
      extensions: composeExtensions,
      content:
        '<p><img src="/api/mail/resources/image/token.sig" data-cid="logo@homemail"></p>',
    });

    expect(editor.getHTML()).toContain('src="/api/mail/resources/image/token.sig"');
    expect(editor.getHTML()).toContain('data-cid="logo@homemail"');

    editor.commands.insertContent({
      type: 'image',
      attrs: {
        src: 'data:image/png;base64,cG5n',
        alt: 'inline.png',
        cid: 'inline@homemail',
      },
    });

    expect(editor.getHTML()).toContain('src="data:image/png;base64,cG5n"');
    expect(editor.getHTML()).toContain('alt="inline.png"');
    expect(editor.getHTML()).toContain('data-cid="inline@homemail"');
    editor.destroy();
  });
});
