import { Injectable } from '@angular/core';
import { BehaviorSubject } from 'rxjs';
import uploadLimits from '../../../shared/upload-limits.json';
import { filesByName, findKeepJsonEntries, importedNoteFingerprint, keptNoteFromKeep, readTakeoutEntries } from '../../../shared/takeout-notes';
import { uiText } from '../i18n/messages';
import { blockFileReader } from '../utils/block-file-reader';
import { createNoteHtmlContainer, safeNoteUrl, sanitizeNoteHtml } from '../utils/note-html';
import { createUuid } from '../utils/uuid';
import type { TakeoutImportResult } from './notes.service';
import { ImportedNote, OfflineStoreService } from './offline-store.service';
import { OfflineSyncService } from './offline-sync.service';
import { WorkspaceService } from './workspace.service';

// Saved together, so a large library doesn't need a transaction per note
// while photos never pile up in memory.
const BATCH_NOTES = 25;
const BATCH_BYTES = 16 * 1024 * 1024;

function plainText(value: unknown) {
  const container = createNoteHtmlContainer();
  container.innerHTML = sanitizeNoteHtml(value);
  return (container.textContent || '').replace(/\s+/g, ' ').trim();
}

/** Imports Google Keep notes into the notes on this device, without a server (#262). */
@Injectable({ providedIn: 'root' })
export class TakeoutImportService {
  readonly progress$ = new BehaviorSubject<{ done: number; total: number } | null>(null);

  constructor(private store: OfflineStoreService, private sync: OfflineSyncService, private workspaces: WorkspaceService) {}

  async import(zip: Blob): Promise<TakeoutImportResult> {
    const workspace = this.workspaces.local;
    if (!workspace || this.progress$.value) throw new Error(uiText('settings.could_not_finish_importing'));
    this.progress$.next({ done: 0, total: 0 });
    let archive: { close(): Promise<void> } | undefined;
    let saved = false;
    try {
      const { ZipReader } = await import('@zip.js/zip.js');
      const reader = new ZipReader(await blockFileReader(zip), { useWebWorkers: false, checkSignature: true, checkOverlappingEntry: true });
      archive = reader;
      const entries = await readTakeoutEntries(reader, { maxEntryBytes: uploadLimits.maxFileBytes });
      const found = await findKeepJsonEntries(entries);
      if (!found.length) throw new NoKeepNotes();

      const files = filesByName(entries);
      const existing = new Set((await this.store.listNotes(workspace.partition)).map(importedNoteFingerprint));
      const result = { imported: 0, skipped: 0, deduped: 0, errors: 0, pinnedCount: 0, total: found.length };
      let batch: ImportedNote[] = [], batchBytes = 0;
      const save = async () => {
        if (!batch.length) return;
        await this.store.importNotes(workspace, batch);
        saved = true;
        result.imported += batch.length;
        result.pinnedCount += batch.filter(item => item.note.pinned).length;
        batch = []; batchBytes = 0;
      };

      for (const [index, entry] of found.entries()) {
        this.progress$.next({ done: index, total: found.length });
        try {
          const source = JSON.parse(new TextDecoder().decode(await entry.getData()));
          if (source.isTrashed) { result.skipped++; continue; }
          const { images, labels, ...note } = keptNoteFromKeep(source, files, { sanitizeHtml: sanitizeNoteHtml, safeUrl: safeNoteUrl, plainText });
          const fingerprint = importedNoteFingerprint(note);
          if (existing.has(fingerprint)) { result.deduped++; continue; }
          const blobs: ImportedNote['blobs'] = [];
          const stored = [];
          for (const image of images) {
            const data = await image.entry.getData().catch(error => { if (error?.code === 'TAKEOUT_LIMIT' && image.entry.size <= uploadLimits.maxFileBytes) throw error; });
            if (!data) continue;
            const dataUrl = `/__kept_local_media/${createUuid()}`;
            blobs.push({ key: `media:${dataUrl}`, value: new Blob([data], { type: image.mimeType === 'image/jpg' ? 'image/jpeg' : image.mimeType }) });
            stored.push({ id: `img-${createUuid()}`, dataUrl, name: image.name, placement: 'top' as const });
            batchBytes += data.length;
          }
          existing.add(fingerprint);
          batch.push({ note: { ...note, images: stored }, labels, blobs });
        } catch (error: any) {
          if (error?.code === 'TAKEOUT_LIMIT') throw error;
          console.warn('Could not import a Google Keep note', entry.entryName, error);
          result.errors++;
        }
        if (batch.length >= BATCH_NOTES || batchBytes >= BATCH_BYTES) await save();
      }
      await save();
      return result;
    } catch (error) {
      console.error('Google Keep import failed', error);
      throw new Error(uiText(error instanceof NoKeepNotes ? 'settings.no_google_keep_notes_in_this_zip' : 'settings.could_not_finish_importing'));
    } finally {
      await archive?.close().catch(() => {});
      this.progress$.next(null);
      if (saved) {
        await this.workspaces.refresh();
        this.sync.cacheChanged$.next();
      }
    }
  }
}

class NoKeepNotes extends Error {}
