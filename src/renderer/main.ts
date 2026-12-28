import { createApp } from 'vue';
import App from './App.vue';
import './styles/app.css';
import './styles/shell.css';
import { act, initStore } from './store/browser';

initStore();
createApp(App).mount('#app');
act('ready');
