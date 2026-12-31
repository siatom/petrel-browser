import { createApp } from 'vue';
import BookmarkPopup from './components/BookmarkPopup.vue';
import './styles/base.css';
import { applyQueryBootstrap } from './bootstrap';

applyQueryBootstrap();

createApp(BookmarkPopup).mount('#app');
