import { createApp } from 'vue';
import FindPopup from './components/FindPopup.vue';
import './styles/base.css';
import { applyQueryBootstrap } from './bootstrap';

applyQueryBootstrap();

createApp(FindPopup).mount('#app');
