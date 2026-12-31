import { createApp } from 'vue';
import App from './App.vue';
import './styles/app.css';
import './styles/shell.css';
import { act, initStore } from './store/browser';
import { applyQueryBootstrap } from './bootstrap';

document.documentElement.dataset.platform = window.browser.platform;
const params = new URLSearchParams(location.search);
if (params.has('dataDialog')) {
  applyQueryBootstrap();
  void import('./components/DataDialog.vue').then(({ default: DataDialog }) => {
    createApp(DataDialog, { origin: params.get('dataDialog') }).mount('#app');
  });
} else if (params.has('printDialog')) {
  applyQueryBootstrap();
  void import('./components/PrintDialog.vue').then(({ default: PrintDialog }) => {
    createApp(PrintDialog, {
      title: params.get('printTitle') ?? '',
      url: params.get('printUrl') ?? '',
    }).mount('#app');
  });
} else {
  void initStore().then(() => {
    createApp(App).mount('#app');
    act('ready');
  });
}
