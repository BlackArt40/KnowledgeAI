<script setup lang="ts">
// 会话侧栏（V4）：
// 新建/搜索/近期|归档切换/我的+团队共享分组/⋯菜单（归档恢复|标签|删除）。
// 移动端长按手势后置——⋯按钮点击菜单在触屏同样可用。
import { computed, ref } from "vue";
import { useTranslation } from "i18next-vue";
import {
  Plus,
  Search,
  MoreFilled,
  ChatDotRound,
  Share,
  PriceTag,
  Delete,
  FolderRemove,
  FolderOpened,
} from "@element-plus/icons-vue";
import type { ConvLite, SharedConv } from "@/api/chat";

const props = defineProps<{
  conversations: ConvLite[];
  sharedConvs: SharedConv[];
  activeConv: string | null;
  archivedView: boolean;
}>();
const emit = defineEmits<{
  (e: "toggleArchived"): void;
  (e: "new"): void;
  (e: "select", id: string): void;
  (e: "remove", id: string): void;
  (e: "archive", id: string, archived: boolean): void;
  (e: "tags", id: string): void;
}>();
const { t } = useTranslation();

const search = ref("");
const menuFor = ref<string | null>(null);

const filtered = computed(() =>
  props.conversations.filter((c) => c.title.toLowerCase().includes(search.value.trim().toLowerCase()))
);

function toggleMenu(id: string) {
  menuFor.value = menuFor.value === id ? null : id;
}

function menuArchive(c: ConvLite) {
  menuFor.value = null;
  emit("archive", c.id, !c.archived);
}

function menuTags(id: string) {
  menuFor.value = null;
  emit("tags", id);
}

function menuRemove(id: string) {
  menuFor.value = null;
  emit("remove", id);
}
</script>

<template>
  <div class="conv-list">
    <div class="top">
      <el-button
        type="primary"
        class="new-btn"
        :icon="Plus"
        @click="emit('new')"
      >
        {{ t("page.chat.newChat") }}
      </el-button>
    </div>
    <div class="filters">
      <div class="search-box">
        <el-icon
          :size="12"
          class="search-ico"
        >
          <Search />
        </el-icon>
        <input
          v-model="search"
          class="search-input"
          :placeholder="t('page.chat.searchConversations')"
          :aria-label="t('page.chat.searchConversations')"
        >
      </div>
      <!-- 近期 / 归档 视图切换 -->
      <div class="view-toggle">
        <button
          type="button"
          class="vt"
          :class="{ on: !archivedView }"
          @click="archivedView && emit('toggleArchived')"
        >
          {{ t("page.chat.myConversations") }}
        </button>
        <button
          type="button"
          class="vt"
          :class="{ on: archivedView }"
          @click="!archivedView && emit('toggleArchived')"
        >
          {{ t("page.chat.archived") }}
        </button>
      </div>
    </div>
    <div class="items kai-scroll">
      <div
        v-if="filtered.length === 0 && sharedConvs.length === 0"
        class="empty"
      >
        <el-icon
          :size="22"
          class="empty-ico"
        >
          <ChatDotRound />
        </el-icon>
        <p class="empty-text">
          {{
            search ? t("page.chat.noMatchingConversations") : archivedView ? t("page.chat.noArchivedConversations") : t("page.chat.noConversationsYet")
          }}
        </p>
      </div>
      <p
        v-if="!archivedView && filtered.length > 0 && sharedConvs.length > 0"
        class="group"
      >
        {{ t("page.chat.myConversations") }}
      </p>
      <div
        v-for="c in filtered"
        :key="c.id"
        class="item-wrap"
      >
        <div
          class="item"
          :class="{ active: activeConv === c.id }"
          @click="emit('select', c.id)"
        >
          <el-icon
            :size="13"
            class="item-ico"
          >
            <ChatDotRound />
          </el-icon>
          <span class="item-main">
            <span class="item-title">{{ c.title }}</span>
            <span
              v-if="c.tags && c.tags.length > 0"
              class="item-tags"
            >
              <span
                v-for="tag in c.tags"
                :key="tag"
                class="tag"
              >#{{ tag }}</span>
            </span>
          </span>
          <button
            type="button"
            class="more"
            :class="{ show: activeConv === c.id || menuFor === c.id }"
            :aria-label="t('page.chat.conversationActions')"
            @click.stop="toggleMenu(c.id)"
          >
            <el-icon :size="13">
              <MoreFilled />
            </el-icon>
          </button>
        </div>
        <!-- ⋯ 菜单：归档/恢复 · 标签 · 删除 -->
        <template v-if="menuFor === c.id">
          <div
            class="menu-overlay"
            @click="menuFor = null"
          />
          <div class="menu">
            <button
              type="button"
              class="menu-item"
              @click.stop="menuArchive(c)"
            >
              <el-icon :size="12">
                <component :is="c.archived ? FolderOpened : FolderRemove" />
              </el-icon>
              {{ c.archived ? t("page.chat.restoreConversation") : t("page.chat.archiveConversation") }}
            </button>
            <button
              type="button"
              class="menu-item"
              @click.stop="menuTags(c.id)"
            >
              <el-icon :size="12">
                <PriceTag />
              </el-icon>
              {{ t("page.chat.editTags") }}
            </button>
            <button
              type="button"
              class="menu-item danger"
              @click.stop="menuRemove(c.id)"
            >
              <el-icon :size="12">
                <Delete />
              </el-icon>
              {{ t("page.chat.deleteConversation") }}
            </button>
          </div>
        </template>
      </div>
      <p
        v-if="!archivedView && sharedConvs.length > 0"
        class="group"
      >
        {{ t("page.chat.teamShared") }}
      </p>
      <div
        v-for="c in archivedView ? [] : sharedConvs"
        :key="c.id"
        class="item-wrap"
      >
        <div
          class="item"
          :class="{ active: activeConv === c.id }"
          @click="emit('select', c.id)"
        >
          <el-icon
            :size="13"
            class="item-ico shared"
          >
            <Share />
          </el-icon>
          <span class="item-main">
            <span class="item-title">{{ c.title }}</span>
          </span>
          <span class="owner">{{ c.ownerName }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped src="../../styles/conversation-sidebar.css"></style>
