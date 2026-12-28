import { Injectable } from '@angular/core';
import JSZip from 'jszip';
import { uiText } from '../i18n/messages';
import type { NoteI } from '../interfaces/notes';
import { imageMarkdown, noteBodyToMarkdown, noteHtmlToText, noteMarkdownFile } from '../utils/note-markdown';
import { AuthService } from './auth.service';
import { NoteLockService } from './note-lock.service';
import { NotesService } from './notes.service';

const EXTENSIONS: Record<string, string> = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'image/bmp': 'bmp' };

/** A ZIP of Markdown files, with the notes' photos and drawings beside them. */
@Injectable({ providedIn: 'root' })
export class MarkdownExportService {
  constructor(private notes: NotesService, private auth: AuthService, private locks: NoteLockService) {}

  async export(): Promise<{ zip: Blob; missingImages: number }> {
    const zip = new JSZip();
    const names = new Set<string>();
    let missingImages = 0;
    for (const note of await this.notes.getAll()) {
      const title = noteHtmlToText(note.noteTitle) || uiText('main.untitled_note');
      const name = this.fileName(note, title, names);
      const images = new Map<string, string>();
      const waiting: Promise<void>[] = [];
      // Links are written first, then the files they point to are fetched.
      const image = (src: string, alt: string) => {
        const url = this.auth.canonicalImageUrl(src);
        // An image on another website stays a link to it.
        if (/^https?:/i.test(url) || !url) return imageMarkdown(url, alt);
        if (!images.has(url)) {
          const token = `kept-image-${images.size + 1}-${name.length}`;
          images.set(url, token);
          waiting.push(this.notes.fetchImageBlob(url).then(async blob => {
            const path = `images/${this.slug(name)}-${token.split('-')[2]}.${EXTENSIONS[blob.type] || 'png'}`;
            zip.file(path, await blob.arrayBuffer());
            images.set(url, path);
          }).catch(error => {
            console.warn('Could not add an image to the Markdown export', error);
            missingImages++;
            images.set(url, '');
          }));
        }
        return imageMarkdown(images.get(url)!, alt);
      };
      const encrypted = this.locks.isEncrypted(note);
      let markdown = noteMarkdownFile(note, {
        title,
        body: encrypted ? `_${uiText('settings.locked_note_not_in_export')}_` : noteBodyToMarkdown(note, { image }),
        images: {
          top: encrypted ? [] : (note.images || []).filter(item => item.placement !== 'bottom').map(item => image(item.dataUrl, item.name)),
          bottom: encrypted ? [] : (note.images || []).filter(item => item.placement === 'bottom').map(item => image(item.dataUrl, item.name))
        }
      });
      const tokens = [...images];
      await Promise.all(waiting);
      for (const [url, token] of tokens) {
        const path = images.get(url)!;
        markdown = path ? markdown.split(`](${token})`).join(`](${path})`)
          : markdown.replace(new RegExp(`!\\[[^\\]\\n]*\\]\\(${token}\\)`, 'g'), '');
      }
      zip.file(name, markdown, { date: note.updatedAt ? new Date(note.updatedAt) : undefined });
    }
    return { zip: await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' }), missingImages };
  }

  // "2026-01-31 - Title.md", numbered when two notes share a date and title.
  private fileName(note: NoteI, title: string, used: Set<string>) {
    const safe = Array.from(title.replace(/[/\\?%*:|"<>#^[\]\u0000-\u001f]/g, '-')).slice(0, 80).join('').replace(/[. ]+$/, '');
    const base = `${note.createdAt ? note.createdAt.split('T')[0] : 'unknown-date'} - ${safe || uiText('main.untitled_note')}`;
    let name = base;
    // Compared without case: Windows and macOS treat "A.md" and "a.md" as one file.
    for (let copy = 2; used.has(name.normalize().toLowerCase()); copy++) name = `${base} (${copy})`;
    used.add(name.normalize().toLowerCase());
    return `${name}.md`;
  }

  private slug(name: string) {
    return name.slice(0, -3).normalize().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
  }
}
