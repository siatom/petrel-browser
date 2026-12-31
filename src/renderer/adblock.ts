import { createApp } from 'vue';
import AdblockPopup from './components/AdblockPopup.vue';
import './styles/base.css';
import { applyQueryBootstrap } from './bootstrap';

applyQueryBootstrap();

createApp(AdblockPopup).mount('#app');
