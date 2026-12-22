import { NoteI, NoteImageI } from '../interfaces/notes';
import { LabelI } from '../interfaces/labels';
import { bgColors, bgImages } from '../interfaces/tooltip';
import { codeBlockHtml } from './code-blocks';

// What seeding adds to a particular example note (a reminder, a file, photos).
// Keyed by note rather than list position, so notes can be added or reordered.
export type DemoKey = 'links' | 'linkCard' | 'checklist' | 'labels' | 'drawing' | 'patterns' | 'images' |
  'album' | 'formatting' | 'reminder' | 'files';
export type DemoNote = NoteI & { demoKey: DemoKey };

export interface DemoNoteOptions {
  // A note that is only a link shows as one large preview card. Libraries kept
  // only on this device don't fetch previews, so there it would be a bare link.
  linkCard?: boolean;
  albumImages?: NoteImageI[];
}

// Photos for the Photo Album note, bundled with the app and loaded when the
// example notes are created rather than built into the code.
export const demoAlbumPhotoFiles = ['spiral-stairs.webp', 'latte-art.webp', 'mountain-lake.webp', 'aurora.webp', 'wave.webp'] as const;

export async function loadDemoAlbumPhotos(): Promise<File[]> {
  const photos = await Promise.all(demoAlbumPhotoFiles.map(async name => {
    try {
      const response = await fetch(`assets/images/demo-album/${name}`);
      if (!response.ok) return undefined;
      const blob = await response.blob();
      return new File([blob], name, { type: blob.type || 'image/webp' });
    } catch { return undefined; }
  }));
  return photos.filter((photo): photo is File => !!photo);
}

// Shared starter content for server accounts and new device libraries, in the
// order they show.
export function createDemoNotes(label: LabelI, options: DemoNoteOptions = {}): DemoNote[] {
  const notes: Partial<DemoNote>[] = [
    {
      demoKey: 'links',
      noteTitle: 'Saved Links 🔗',
      noteBody: 'You can save links in Kept and they\'ll automatically generate a full preview for you! Check out the project here:<br>https://github.com/ericerkz/kept' +
        (options.linkCard ? '<br><br>Paste just a link on its own and the whole note becomes the preview, like the card next to this one.' : ''),
      bgColor: bgColors.sky,
      pinned: true, archived: false, trashed: false, isCbox: false, labels: []
    },
    ...(options.linkCard ? [{
      // Only the link: a title, text, photo or checklist makes it a normal note.
      demoKey: 'linkCard' as const,
      noteTitle: '',
      noteBody: 'https://www.keepitkept.xyz/',
      bgColor: bgColors._,
      pinned: true, archived: false, trashed: false, isCbox: false, labels: []
    }] : []),
    {
      demoKey: 'checklist',
      noteTitle: 'My Cozy Day Plan (Checklist!) ☁️',
      noteBody: 'Look! You can make sweet little checklists to keep track of your day. Just like this one! ✨',
      isCbox: true,
      checkBoxes: [
        { data: 'Sip some Oat milk latte ☕', done: true, id: 1 },
        { data: 'Watch newest season of Aggretusko 🤘', done: true, id: 2 },
        { data: 'Migrate off Google Keep', done: false, id: 3 }
      ],
      bgColor: bgColors.creamsicle,
      pinned: false, archived: false, trashed: false, labels: []
    },
    {
      demoKey: 'labels',
      noteTitle: 'Everything in its place! 🎀',
      noteBody: 'Keep things tidy and sweet with labels. This one is for your most special thoughts! ✨',
      bgColor: bgColors.lavender,
      labels: [{ ...label, added: true }],
      pinned: false, archived: false, trashed: false, isCbox: false
    },
    {
      demoKey: 'drawing',
      noteTitle: 'Doodle Corner (Canvas Note!) 🖍️',
      noteBody: 'Click the paint icon to start your first masterpiece. You can even draw lists like this one! ✨',
      bgColor: bgColors.mint,
      images: [{
        // The reserved 'drawing' ID makes this a canvas note. A PNG, like the
        // drawing editor saves: the server only keeps raster images.
        id: 'drawing',
        dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAZAAAAGQCAMAAAC3Ycb+AAAAaVBMVEVMaXEfICMfICMgICMfICMfICR4PlMfICMfICMeHiEfICMfICMfICMfICMfICMgICQfICMfICMfICMfICMfICPwYpHwYZLwYpLwYpLwYZIfICOmSmkgIST4u9DwY5L2nbzyeKL1kLL3rsh5Dn+4AAAAHHRSTlMA28o/6B0GtPUOS6eNmXcsYjWBVWss5IhSwZ99ze9zfAAAAAlwSFlzAAALEwAACxMBAJqcGAAADoVJREFUeNrtnWl76iwQhrOQhewmaW29PK3t//+RL5BoNsiiEvM2z/3pnEq1zhNmYBjAMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0EJAzoSYpmV5p7y0ne3/uST424KQcwffy213238u+duCnIeQMNj0n7s7QRhm6UKQ131Dx0kPhyDLT5bfSFJAkJd9w1ZvSLP4GlVCCkFegN8VhHM4VR3FdCDIJgQxDBr5G1Vkp4Iw12Xxr25RCPIKQWRmd0P+3U8QZCuC1IrYEGQrghiUey0LgmxGEOOwwS6ya0EM7rRCCGKsnlxUCWLzbKMLQTYjiGFuzmftXJATezGHIKsLopyQZ5sLIjsXxN7cwPfvC2KOCeKct7ZAtw9BUtWLFIKsjjUmiMvHvRBkdUEOEGRbgtiIIdvBGxMkwCjrJYIo6xli9mIEQVaFJxAz1SCLZx4DCLIqvBOUI68RJBfXJWLfMDGUiRPVaxBEF7kyf1iKwhMXgqxLoojbjlhS99ON1Z7/fUG4X4qH4TwXhVl+sLXac22CuG8M9zmtHqIYZtjdoC5d7OuxgedTy1/gfhzfvwTvn8c3Vau34+e11fFDnyg8w+61uoadeNeKa8sx9iCIe1Wj5vPoyhp9dhq9H3VJkoqSUYdVv5d5aJmtXSKSHQk3c7iHoswK5y8I8iHkuPx8M34uF6m1a80u11ai0Yc+lyXdIELV5rBDMrGNxMmYuL5vWqdsVDUnO81qp0+QD27o7383foW53zuO6+1dSPbbtPrmjT7W2NJWdY7YHjGHbbWFk2SK3aLd4mwVCtXmttMpCNejJUdj7WPT5tjTrGqkSxGZIGY0IsiptylxMA4OzMH7ScfKc9vpFOSNmfX334AfHkrqx8PlweNn2OaX/fhNgyCBL3dZCR3d/0a8KK72W/ndPuJGsreLB+82t51eQT6H/aOy9uWqCNfj8itrw/rIp6FpQaSotrTFXqu/+DlVChJWPciJhXa0XxDMB26J7VDqsDFb7Y96bza3nV5BWAe5/JNzqc39OdrkTVO6t2gNe/PbsJdkckGsQzfdlfft7MetCO3E/tDSc9tpFuQodVg3cx9FC5Ue3GkdV8ku0iKsNfEciSCx2/vtVkLYkwX6gwgWntFbhZnTTrMgn2prC0U+Pr7GW+jwWaUsd0KTynmRdGCObq6ekvaSiegw3uAZp8L+WS+PPKOdZkFcabRudYD395EuJGK/q2ciInkqaSJ6CbEnzBG19BTqWLJ5LvdQhBoL2+kW5E0R0lsj26kGTw4iLtugnolZeZLnESOO4/BKHeFPUZ7nSZKUZSke7CAIbDtNHQZ1u8vuPHPsSyd4jt92jHPbvVgQ7rQu/1YSxM6SPA49jnAfUszq9JMGWVPeJMq5YBlX8GTbByEXpW5v2cU0WsV5uXp5xpwhCGWHHaS2HRS2RkF+Rx3WUwWxJ6zcVoRMClL/zBq8HIanOI5YF0tyMRwrioJ1MN7R/LqTCWiD6CI2vb2UpsLuQVAUWVaWiRhVhGHrM2x9gvz7HdVDhyDMH4nwXdaPddc6tJpoJOnBrowigjozi3Bw8UkYxr91IrOrXhf+KeaydjKGj4ROQSZ4qssq7NShk3UnrteJskMP7tKCkCxlkgUB7yHhVa3uY1x1H9LY3FJZ3JKqZVk9QVjXY88Sc5O2tlHWNHpGWcJtK4uvulF2PKSag6pUl1LhdlgP46NrM+NupxShphpE8FFEaxzBhxLcn534T8XrbEARmlWKxorYcEKclUPdNeYh0+iZh6jGve0o684ShJwnICObtuihSE6WZZJe9Wo7BcmSj0+fqT8iiJ6ZerVEpXxVFMsVswTxpwTxFad5sHyNJWl3fR5a5OulTqbRlDoRJe7qbYaiWu70HEGItFQijQe/2Jl28l+0LCJ59RkTkZ+HQoiO5KLM9/cX3clTXNa1hKhTTHSwJC07KZZznFa6PV8Q4/2RIHL5ejdWL+9lHYg0ei0N6pPQuAkQXsQG347T+gwxoiC3tzyQpwvyiM/S5bGqTMZpll7j5vCmMoPDMZx5XTNuCiZanxH1SvVS//z8FcOfzXks4ZTMWcPicXMkSzdRp9Uj73UW05vPEOOJbFBt/NQ19c/7x1maFgzrrZ0jUb01LB43Bz+sxl9w5JlI+p5NW5U+LAa1xa6pocjh++5puqZCoGoVNxi1szUr12ouq5aPBstd3c+IhznI6NmCuHeHdRbSXZ17RNQnaDiNR5swhzqtrpzhRCMJdsn2R1tHXdb31jqIcM2eMWOz+oQ5lAtP0sr5Qr7bofkMyZkGztMFYV3k674Ioq+DiLk6MWbsjZ4yh9hSEs48tV2xEaL5DMlRXlRDKeldA60fnR1kYptBS5DJ7QiefLG8NqX/FEGevXH+8465yK++Idb0RpzWZvXJDTtVeY9py+OL9RSXZT75y799LY/rF21zkIeTj331qqlF2Dutw02G+xXvDepP3zh/XBzXv7VN0h8P+QNF6tyUVTaa0KxaC6aSMWy0eNgbPz27+r7Qaf1qjegPDooNddEu8WJW/MB2ndRJdfs5E8PnX9vwsdBpXfRG9CkDk6WnB0gTuL0Kr3ZualnqxNdw/Plx0Ujr56UOSzynS08PCLzB2lTsqJNZi5KLOo76WOS0XuywhJdYbgSn2arIA0ruzEq/B9Ppd1/LPjrFPhGFHi8cYVXDVfUJZ+PDM7ZtkZUpZDZd6t9GFqgyPV9zfhh5bQCpkkex1o9YtISr7Wyi40xFXhxAhJcgunfbur0iB9LroA36zoriO6V+Zunx+cIAUohnd5XTNG5lQOTcyQb0yoA0PhXvM+aH3y8N6HXEffV5QPX2IT/UfG/cjMD+0oDuZuS8kfOZXHaugaP/wfyYUuT363UBnSaVq/BLYz9MBfbLqwK6k3kj5wLsVpGX6OGmWWSN7Yz+24xsgr5tlF7BPVFx+EyWRJ7pT2U7/jYjg9+1BryBogBUfpTDfhVZbQIi1cPKU2On8JN/fqR6vL+94oJ7toiRB9TYMVJF1tODuyxCTJPtGQujpDjsWotGke/hBP0NltmMItBjW4pAj9cr0j5T4/vFK1LA6Jz89/312hUp0FUEemxLEeixLUWgx8YUgR6bUwR6bEsR6LGt+QjmHwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/j84WWiZvm9ap8yBNV6NW3Su8LAKFzZ5Je1rOla4rAPMvXuwTUznXhax0n0Su4HW3spLbIcdBG8n9eUIFp11ncpaN67sTI/O2ftOdVGXVUxfOLTanUT7wZPdFHIwhz4sUl2rt8atXfshk9+BTm+3dY5dWrfevXb7cVjckparuONz4lrH9W5+3A+J6j5TcfFpc6mk7OLT9e5G3RGm6nbuyhuZY1cDr3Z78I44qG7EpvXtRwf15dnr3a+9M48Vqq7t9jv3GA6ul1/tBvq9jXmlcZiHaK+rVtS7qDgeertI+13Gewgh0ssK+Wyx7AQRcXW01WtiG4PbpS1Y1XjypWCKq5udrj5CzN6Yqt9EfssSwYxeiT8liN8K4t3/it/tRfB+E8UzQGD4uwUhXWufpwU5z/hIjMTudVlt7+L0rK1wWVOCWNu4g/r/GNQlEfu8rImMnLs1jI3vGfZKxrTnZU0MVfbsHMFrLZ8YSmZ952VN5MOsKimTYY1xceokG6Z2lzWRU/j1BchIRMqDSKJKLg4yh11rz2gix66Xv9iyL7rJovR7L7fes/aMJqo4El3H2/4pgCbsES3s1KGjC1S1//Haq089a7ul+FFYpAfbLm9LjGVSkV+p/1+WWVYUQRDYhzQ9xLcpEInt3evhCcI4SspQmP2QOgzaoRaBXSbdmq1wO0dRHJ/CkL3D1fUwmibeTMzmd/auid22C6nuUZdZrFc7J7H2jCYjWC1NfCvOS95xd+nB7CyJ4rA2S1VWZU0IwhoMrB2GsdfqPSTiI+FzYAuYX6o4VP+3g6AosiwrmUvLI9bFBpqY9btGSbbPDuM6zFhBkVQ2NUPuh1qIei1Sy3ViAYD/SxhaeDdXVig3M6jXoZ3yP6CILL8nCWPXLsypSxetshnD0kz0D0JbdaIqa89oMlXqHdaakPAEQdrFvcSL2aAoD2uJ/I5dZlj7PkH4Q5FUDpJluWhqB7sfdx0saa7XNtYShD0VVZ88Y/WqzjB5g7Wp2DFWFIRPFysvCTGuXsNrzSas3LnD2g8JUme5ckjRSkcFJZv35ZldSFa+hbXHl8QfFERkclAlYcxc+RbWHl8Sf1SQOYvy+13blSyYE7EkrpxMu4/aE4IYIyvf9nBhyRJKpUqPd36wpCSHy1IQD5LAriXKEr2xPQc8/es9GtRRAaFaSjyHLUXcsKq9Hg27j1WUVMNeE8NeQ73TLaOdTIpXV/qU6g5ydjAx1AI1r1lxtvxRp//Ew8t7ih8oqxfCeydB5Jo6AeMpx9Zc0Wm2ViWDkZYrNoDetYOqSS6aNgw/Y+G7enavpVSFdA90vT96+QPuBie//xFA0Uny2xqV2cqkZH69HhXUP3OCqHY4i/d82jFpFEdZ0AxNArbAVwZdU9k3IxLTspold7LQ4RyiZr3RLNE7HpAplp6OsugJp6XZWvw9wKiPkZ56hfPklC6SNEIZkPHsI7auo2E+Nl5WgohCOY1lEofllTsoJd0WKLbeFtiOsMHjbrBhZzvkZxz3YGxt6QtLHsa2dmLDXxnbLp8Arxxk4WgNAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB75D8JpRBMedjePAAAAABJRU5ErkJggg==',
        name: 'Handwritten List|bg:rules',
        placement: 'top'
      }],
      pinned: false, archived: false, trashed: false, isCbox: false, labels: []
    },
    {
      demoKey: 'patterns',
      noteTitle: 'Lemon Squeezy Patterns 🍋',
      noteBody: 'Notes can wear a repeating pattern, like these lemons! Open the palette icon and pick one under Background. Patterns follow your note\'s colour, so try a few. You can also <mark class="hl">highlight text</mark> to make the important bits pop. ✨',
      bgColor: bgColors.lemon,
      pattern: 'lemons',
      pinned: false, archived: false, trashed: false, isCbox: false, labels: []
    },
    {
      demoKey: 'images',
      noteTitle: 'Our Icon (In-Situ Images!) ✨',
      noteBody: 'This card shows how you can add beautiful images directly to your notes. <div class="inline-note-image-wrap" contenteditable="false"><img class="inline-note-image" src="/assets/images/keep2x.png" alt="logo"></div> It\'s the perfect way to save your favorite memories right in the middle of your text! 🥰',
      bgColor: bgColors.cornflower,
      pinned: false, archived: false, trashed: false, isCbox: false, labels: []
    },
    {
      demoKey: 'album',
      noteTitle: 'Photo Album 📸',
      noteBody: 'Add as many photos as you like! The overview keeps photo-heavy notes tidy with a compact layout and a +N count, and opening the note shows every photo in place. Tap the image icon to add your own. 🖼️',
      bgColor: bgColors.periwinkle,
      images: options.albumImages || [],
      pinned: false, archived: false, trashed: false, isCbox: false, labels: []
    },
    {
      demoKey: 'formatting',
      noteTitle: 'Make It Fancy ✍️',
      noteBody: '<h2>Headings, too!</h2>' +
        '<div>Make words <b>bold</b>, <i>italic</i> or <u>underlined</u>, and keep lists tidy:</div>' +
        '<ul><li>Bullet points</li><li>For all the little things</li></ul>' +
        '<blockquote>Quotes stand out on their own.</blockquote>' +
        codeBlockHtml('const kept = "everything";', 'javascript', 'user') +
        '<div>Select some text and use the formatting buttons in the toolbar to try it. 🎨</div>',
      bgColor: bgColors.sage,
      pinned: false, archived: false, trashed: false, isCbox: false, labels: []
    },
    {
      demoKey: 'reminder',
      noteTitle: 'A Little Nudge... ⏰',
      noteBody: 'Set a reminder and we\'ll handle the whole "remembering-things" stuff - with push notifications across all devices. If you have a preferred calendar for that stuff, you can set them up to sync to that, too.<br><br>Bonus: this card uses a background image — try the palette icon in the toolbar to set your own.',
      bgColor: bgColors.flamingo,
      bgImage: `url(${bgImages.romantic})`,
      pinned: false, archived: false, trashed: false, isCbox: false, labels: []
    },
    {
      demoKey: 'files',
      noteTitle: 'Files Welcome 📎',
      noteBody: 'Need to keep a PDF, doc, or zip alongside your notes? Drop in any file up to 100 MiB with the paperclip icon. Files download with their original names — perfect for receipts, manuals, or that ZIP you keep losing track of. 📂',
      bgColor: bgColors.peach,
      pinned: false, archived: false, trashed: false, isCbox: false, labels: []
    }
  ];
  return notes.map(note => ({ bgImage: '', checkBoxes: [], images: [], isDemo: true, ...note }) as DemoNote);
}

// The note as saved: the demo key only tells seeding what to add to it.
export function demoNoteForSaving({ demoKey: _demoKey, ...note }: DemoNote): NoteI {
  return note;
}

export const demoWelcomeText =
  'Welcome to Kept!\n' +
  '================\n\n' +
  'This little file is here to show off how attachments work.\n' +
  'You can drop in PDFs, Office docs, ZIPs, plain text, and more —\n' +
  'up to 100 MiB each. Files keep their original names on download,\n' +
  'so receipts, manuals, and anything else you want to keep next\n' +
  'to a note are just a click away.\n\n' +
  '— Kept ✨\n';
