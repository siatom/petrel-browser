<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{ name: string }>();

const kinds: Record<string, string> = {
  pdf: 'pdf',
  doc: 'doc', docx: 'doc', rtf: 'doc', odt: 'doc', wps: 'doc',
  xls: 'sheet', xlsx: 'sheet', xlsm: 'sheet', csv: 'sheet', ods: 'sheet', et: 'sheet',
  ppt: 'slide', pptx: 'slide', pps: 'slide', ppsx: 'slide', odp: 'slide', dps: 'slide',
  json: 'code', js: 'code', mjs: 'code', cjs: 'code', ts: 'code', tsx: 'code', jsx: 'code',
  xml: 'code', html: 'code', htm: 'code', css: 'code', scss: 'code', less: 'code',
  yml: 'code', yaml: 'code', toml: 'code', md: 'code', py: 'code', java: 'code', go: 'code',
  rs: 'code', c: 'code', h: 'code', cpp: 'code', cs: 'code', php: 'code', sh: 'code', sql: 'code',
  exe: 'exe', msi: 'exe', bat: 'exe', cmd: 'exe', com: 'exe', dll: 'exe', apk: 'exe', deb: 'exe', dmg: 'exe',
  zip: 'archive', rar: 'archive', '7z': 'archive', tar: 'archive', gz: 'archive', bz2: 'archive', xz: 'archive', iso: 'archive',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image', bmp: 'image', ico: 'image', psd: 'image', heic: 'image',
  mp3: 'audio', wav: 'audio', flac: 'audio', aac: 'audio', m4a: 'audio', ogg: 'audio', wma: 'audio',
  mp4: 'video', mkv: 'video', avi: 'video', mov: 'video', webm: 'video', wmv: 'video', flv: 'video', m4v: 'video',
  txt: 'text', log: 'text', ini: 'text', conf: 'text', cfg: 'text',
};

const kind = computed(() => {
  const base = props.name.split(/[\\/]/).pop() ?? props.name;
  const dot = base.lastIndexOf('.');
  const extension = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  return kinds[extension] ?? 'generic';
});
</script>

<template>
  <svg class="download-file-icon" :data-kind="kind" viewBox="0 0 40 40" aria-hidden="true">
    <path class="file-page" d="M9.5 6.5A4 4 0 0 1 13.5 2.5h8.2L30 10.8v22.7a4 4 0 0 1-4 4H13.5a4 4 0 0 1-4-4Z"/>
    <path class="file-fold" d="M21.7 2.5v6.3a2 2 0 0 0 2 2H30Z"/>
    <g v-if="kind === 'pdf'">
      <rect x="11.5" y="17.5" width="17" height="11" rx="2.6" fill="currentColor"/>
      <text x="20" y="25.4" text-anchor="middle" font-size="6.2" font-weight="700" fill="#fff" font-family="Segoe UI, Arial, sans-serif" letter-spacing=".2">PDF</text>
    </g>
    <g v-else-if="kind === 'doc'">
      <rect x="12.5" y="17" width="15" height="15" rx="2.6" fill="currentColor"/>
      <path d="M16 21.5h8M16 25h8M16 28.5h5" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/>
    </g>
    <g v-else-if="kind === 'sheet'">
      <rect x="12" y="16.5" width="16" height="16" rx="2.6" fill="currentColor"/>
      <path d="M12 21.8h16M12 27h16M20 16.5v16" fill="none" stroke="#fff" stroke-width="1.4" opacity=".92"/>
    </g>
    <g v-else-if="kind === 'slide'">
      <rect x="11.5" y="16" width="17" height="12.5" rx="2.4" fill="currentColor"/>
      <path d="M18.2 19.5v5.5l4.6-2.75Z" fill="#fff"/>
      <path d="M20 28.5v3.2M15.8 31.7h8.4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>
    </g>
    <g v-else-if="kind === 'code'" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">
      <path d="M16.5 14.5c-2.2 0-3 1.3-3 3.3v2.6c0 1.5-.9 2.2-2 2.2 1.1 0 2 .7 2 2.2v2.6c0 2 .8 3.3 3 3.3M23.5 14.5c2.2 0 3 1.3 3 3.3v2.6c0 1.5.9 2.2 2 2.2-1.1 0-2 .7-2 2.2v2.6c0 2-.8 3.3-3 3.3" stroke-width="2.3"/>
      <circle cx="20" cy="22.6" r="1.35" fill="currentColor" stroke="none"/>
    </g>
    <g v-else-if="kind === 'exe'">
      <rect x="11.5" y="16.5" width="17" height="14" rx="2.4" fill="currentColor"/>
      <path d="M11.5 21h17" fill="none" stroke="#fff" stroke-width="1.4" opacity=".85"/>
      <circle cx="14.6" cy="18.8" r=".9" fill="#fff" opacity=".9"/>
      <rect x="15.4" y="24" width="9.2" height="3.2" rx="1" fill="#fff" opacity=".9"/>
    </g>
    <g v-else-if="kind === 'archive'">
      <rect x="12.5" y="15" width="15" height="17" rx="2.6" fill="currentColor"/>
      <path d="M20 15v17" fill="none" stroke="#fff" stroke-width="1.4" stroke-dasharray="2 2" opacity=".9"/>
      <rect x="18.4" y="20.5" width="3.2" height="5.5" rx="1.1" fill="#fff"/>
    </g>
    <g v-else-if="kind === 'image'">
      <rect x="11.5" y="14.5" width="17" height="17" rx="3" fill="currentColor"/>
      <circle cx="16.4" cy="19.6" r="1.8" fill="#fff"/>
      <path d="m13 29.5 5.2-5.6 3.1 3.1 2.4-2.3 3.8 4.8Z" fill="#fff" opacity=".92"/>
    </g>
    <g v-else-if="kind === 'audio'">
      <path d="M17.5 27V16.8l9-1.8v8.6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="15.5" cy="27" r="2.7" fill="currentColor"/>
      <circle cx="24.5" cy="23.6" r="2.7" fill="currentColor"/>
    </g>
    <g v-else-if="kind === 'video'">
      <rect x="11.5" y="14.5" width="17" height="17" rx="3" fill="currentColor"/>
      <path d="M17.6 19.2v7.6l6.4-3.8Z" fill="#fff"/>
    </g>
    <g v-else fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
      <path d="M15 18.5h10M15 23h10M15 27.5h6.5"/>
    </g>
  </svg>
</template>

<style scoped>
.download-file-icon {
  display: block;
  flex: none;
  width: 40px;
  height: 40px;
  color: var(--file-color);
}
.file-page {
  fill: light-dark(#ffffff, #2b342e);
  stroke: color-mix(in srgb, var(--file-color) 34%, transparent);
  stroke-width: 1;
}
.file-fold {
  fill: color-mix(in srgb, var(--file-color) 42%, transparent);
}
.download-file-icon[data-kind="pdf"] { --file-color: light-dark(#d9483f, #ff837a); }
.download-file-icon[data-kind="doc"] { --file-color: light-dark(#2f6fde, #7eaefc); }
.download-file-icon[data-kind="sheet"] { --file-color: light-dark(#1c8a54, #62cf96); }
.download-file-icon[data-kind="slide"] { --file-color: light-dark(#dd6a2c, #f59a63); }
.download-file-icon[data-kind="code"] { --file-color: light-dark(#cf900f, #e8b94e); }
.download-file-icon[data-kind="exe"] { --file-color: light-dark(#68798c, #a4b6c9); }
.download-file-icon[data-kind="archive"] { --file-color: light-dark(#7f5cc9, #b498f0); }
.download-file-icon[data-kind="image"] { --file-color: light-dark(#1697a3, #5bc8d2); }
.download-file-icon[data-kind="audio"] { --file-color: light-dark(#c2549a, #eb8fc9); }
.download-file-icon[data-kind="video"] { --file-color: light-dark(#7257d1, #a996f4); }
.download-file-icon[data-kind="text"] { --file-color: light-dark(#68796c, #a5b8a9); }
.download-file-icon[data-kind="generic"] { --file-color: light-dark(#7a8a80, #aab9af); }
</style>
