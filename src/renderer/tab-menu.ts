import { createApp } from 'vue';
import TabMenu from './components/TabMenu.vue';
import './styles/base.css';
import { applyQueryBootstrap } from './bootstrap';

applyQueryBootstrap();

createApp(TabMenu).mount('#app');
