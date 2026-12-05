import { Component } from '@angular/core';

// Shown when a note from a quick add link (the browser extension) reaches the
// server: the logo drops in, winks as a check lands, and hops away, all within
// the two seconds before the extension's window closes.
@Component({
  selector: 'app-quick-add-saved',
  templateUrl: './quick-add-saved.component.html',
  styleUrls: ['./quick-add-saved.component.scss'],
  standalone: false
})
export class QuickAddSavedComponent {
  // Where the sparkles fly to, in the logo's colours.
  readonly sparkles = [
    { x: -86, y: -58, size: 14, color: '#fdd663', delay: 0, star: true },
    { x: 84, y: -66, size: 12, color: '#81c995', delay: 40, star: true },
    { x: -98, y: 18, size: 8, color: '#f6aea9', delay: 80, star: false },
    { x: 100, y: 6, size: 16, color: '#fdd663', delay: 20, star: true },
    { x: -54, y: -98, size: 7, color: '#8ab4f8', delay: 110, star: false },
    { x: 46, y: -104, size: 10, color: '#f6aea9', delay: 60, star: true },
    { x: -70, y: 70, size: 9, color: '#81c995', delay: 130, star: true },
    { x: 18, y: -120, size: 6, color: '#fdd663', delay: 150, star: false }
  ];
}
