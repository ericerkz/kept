import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { BehaviorSubject, firstValueFrom } from 'rxjs';
import { environment } from 'src/environments/environment';
import { LabelI, UpdateKeyI } from './../interfaces/labels';
import { AuthService } from './auth.service';
import { OfflineStoreService } from './offline-store.service';
import { OfflineSyncService } from './offline-sync.service';
import { createUuid } from '../utils/uuid';

@Injectable({
  providedIn: 'root'
})
export class LabelsService {
  private loadRevision = 0;
  private readonly apiUrl = `${environment.apiUrl}/labels`;
  labelsList$ = new BehaviorSubject<LabelI[]>([]);

  constructor(private http: HttpClient, private auth: AuthService, private store: OfflineStoreService, private sync: OfflineSyncService) {
    this.sync.cacheChanged$.subscribe(change => { if (change?.positionsOnly) return; if (this.sync.writesLocally) this.load().catch(console.error); });
    this.auth.accessChanges$.subscribe(() => { this.labelsList$.next([]); if (this.auth.isLocal) this.load().catch(console.error); });
  }

  async load() {
    const revision = ++this.loadRevision;
    if (this.sync.writesLocally) {
      const partition = this.sync.partition;
      const labels = await this.store.listResources<LabelI>('label',partition);
      if (partition === this.sync.partition && revision === this.loadRevision) this.labelsList$.next(this.uniqueLabels(labels)); return;
    }
    try {
      const labels = await firstValueFrom(this.http.get<LabelI[]>(this.apiUrl, { headers: this.auth.authHeaders() }));
      if (revision === this.loadRevision) this.labelsList$.next(this.uniqueLabels(labels));
    } catch (error: any) {
      if (!navigator.onLine || error?.status === 0) {
        if (revision === this.loadRevision) this.labelsList$.next(this.uniqueLabels(this.labelsList$.value));
        return;
      }
      throw error;
    }
  }

  // The label with this name, whatever its case, created if there's none. The
  // server looks, so it finds labels this browser hasn't loaded or synced yet.
  async findOrCreate(name: string): Promise<LabelI> {
    const trimmed = name.trim();
    const known = this.labelsList$.value.find(label => label.name.toLowerCase() === trimmed.toLowerCase());
    if (known?.id != null) return known;
    if (!this.auth.isLocal) {
      try {
        const label = await firstValueFrom(this.http.post<LabelI>(`${this.apiUrl}/find-or-create`, { name: trimmed }, { headers: this.auth.authHeaders() }));
        this.load().catch(console.error);
        return { id: label.id, name: label.name };
      } catch (error: any) {
        if (navigator.onLine && error?.status !== 0) throw error;
      }
    }
    return { id: await this.add({ name: trimmed }), name: trimmed };
  }

  async noteCounts(): Promise<Record<string,number>> {
    if (!this.sync.writesLocally) return firstValueFrom(this.http.get<Record<string,number>>(`${this.apiUrl}/counts`,{headers:this.auth.authHeaders()}));
    const notes=await this.store.listNotes(this.sync.partition);
    const counts=new Map<string,number>();
    for (const note of notes) {
      if (note.trashed) continue;
      const organization=note.sharedOrganization;
      const labels=organization ? (this.auth.currentUser?.inheritSharedLabels===false ? organization.personalLabels : organization.ownerLabels) : note.labels;
      const names=new Set((Array.isArray(labels) ? labels : []).filter(label=>label?.added===true).map(label=>label.name));
      for (const name of names) counts.set(name,(counts.get(name) || 0)+1);
    }
    return Object.fromEntries(counts);
  }

  async add(labelObj: LabelI) {
    const name = String(labelObj.name || '').trim();
    if (!name) throw new Error('Label name is required');

    const existing = this.labelsList$.value.find(label => label.name.toLowerCase() === name.toLowerCase());
    if (existing?.id != null) return existing.id;

    if (this.sync.writesLocally) {
      const ordered = this.labelsList$.value.filter(label => label.sortOrder != null);
      const sortOrder = ordered.length ? Math.max(...ordered.map(label => label.sortOrder!)) + 1 : null;
      const value = await this.sync.commit('label.upsert', labelObj.syncId || `label-${createUuid()}`, { name, sortOrder });
      await this.load(); return (value as any).id as number;
    }
    if (!navigator.onLine) return this.addLocal(name);

    try {
      const label = await firstValueFrom(this.http.post<LabelI>(this.apiUrl, { ...labelObj, name }, { headers: this.auth.authHeaders() }));
      await this.load();
      return label.id;
    } catch (error: any) {
      if (error?.status === 0) return this.addLocal(name);
      throw error;
    }
  }

  async delete(id: number) {
    if (this.sync.writesLocally) {
      const value = this.labelsList$.value.find(label => label.id === id);
      if (value?.syncId) await this.sync.commit('label.delete', value.syncId, value);
      await this.load(); return;
    }
    try {
      await firstValueFrom(this.http.delete(`${this.apiUrl}/${id}`, { headers: this.auth.authHeaders() }));
      await this.load();
    } catch (error) {
      console.log(error)
      throw error
    }
  }

  async reorder(labels: LabelI[]) {
    const partition = this.sync.partition;
    for (const [sortOrder, label] of labels.entries()) {
      if (partition !== this.sync.partition) throw new Error('The active workspace changed.');
      const previous = this.labelsList$.value.find(item => item.name.toLowerCase() === label.name.toLowerCase());
      if (previous?.sortOrder === sortOrder) continue;
      if (this.sync.writesLocally) {
        // Note-derived labels may not yet have a catalog entry in this workspace.
        await this.sync.commit('label.upsert', previous?.syncId || `label-${createUuid()}`, { ...previous, name: label.name, sortOrder });
      } else {
        const id = previous?.id ?? await this.add({ name: label.name });
        await firstValueFrom(this.http.patch(`${this.apiUrl}/${id}`, { name: label.name, sortOrder }, { headers: this.auth.authHeaders() }));
      }
    }
    await this.load();
  }

  async update(object: UpdateKeyI, id: number) {
    if (this.sync.writesLocally) {
      const value = this.labelsList$.value.find(label => label.id === id);
      if (!value?.syncId) throw new Error('Label unavailable.');
      const name = String(object.name ?? value.name).trim();
      if (!name) throw new Error('Label name is required.');
      await this.sync.commit('label.upsert', value.syncId, { ...value, name });
      await this.load(); return;
    }
    if (id !== -1) {
      try {
        await firstValueFrom(this.http.patch(`${this.apiUrl}/${id}`, object, { headers: this.auth.authHeaders() }));
        await this.load();
      } catch (error) {
        console.log(error)
        throw error
      }
    }
  }

  private addLocal(name: string) {
    let id = -Date.now();
    const usedIds = new Set(this.labelsList$.value.map(label => label.id));
    while (usedIds.has(id)) id -= 1;

    const labels = this.uniqueLabels([...this.labelsList$.value, { id, name }]);
    this.labelsList$.next(labels);
    return id;
  }

  private uniqueLabels(labels: LabelI[]) {
    const seen = new Set<string>();
    const unique: LabelI[] = [];
    for (const label of labels || []) {
      const name = String(label?.name || '').trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push({ ...label, name });
    }
    return unique.sort((a, b) => this.compareLabels(a, b));
  }

  private compareLabels(a: LabelI, b: LabelI) {
    const byOrder = (a.sortOrder ?? Infinity) - (b.sortOrder ?? Infinity);
    const byName = String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' });
    return byOrder || byName || Number(a.id || 0) - Number(b.id || 0);
  }
}
