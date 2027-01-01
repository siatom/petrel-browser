import { createApp } from 'vue';
import BookmarkQuick from './components/BookmarkQuick.vue';
import './styles/base.css';
import { applyQueryBootstrap } from './bootstrap';

applyQueryBootstrap();

createApp(BookmarkQuick).mount('#app');
