import { createApp } from 'vue';
import FullscreenExit from './components/FullscreenExit.vue';
import './styles/base.css';
import { applyQueryBootstrap } from './bootstrap';

applyQueryBootstrap();
createApp(FullscreenExit).mount('#app');
