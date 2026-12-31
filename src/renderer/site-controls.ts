import { createApp } from 'vue';
import SiteControls from './components/SiteControls.vue';
import './styles/base.css';
import { applyQueryBootstrap } from './bootstrap';

applyQueryBootstrap();

createApp(SiteControls).mount('#app');
