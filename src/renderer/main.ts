import { createApp } from 'vue';
import App from './App.vue';
import './styles/app.css';
import './styles/shell.css';
import { act, initStore } from './store/browser';

import DataDialog from './components/DataDialog.vue';

document.documentElement.dataset.platform = window.browser.platform;
const params = new URLSearchParams(location.search);
if (params.has('dataDialog')) {
  document.documentElement.dataset.theme = params.get('theme') ?? 'light';
  createApp(DataDialog, { origin: params.get('dataDialog') }).mount('#app');
} else {
  initStore();
  createApp(App).mount('#app');
  act('ready');
}
