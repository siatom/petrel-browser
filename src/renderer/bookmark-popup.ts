import { createApp } from 'vue';
import './styles/base.css';
import BookmarkPopup from './components/BookmarkPopup.vue';
import { applyQueryBootstrap } from './bootstrap';

applyQueryBootstrap();

createApp(BookmarkPopup).mount('#app');
