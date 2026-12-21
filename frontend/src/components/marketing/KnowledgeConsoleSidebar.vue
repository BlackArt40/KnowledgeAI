<script setup lang="ts">
// 演示台侧边栏（P1-5：从 KnowledgeConsole.vue 拆出的子组件）。
import { useTranslation } from "i18next-vue";
import { MagicStick, ArrowDown } from "@element-plus/icons-vue";
import type { ConsoleScene } from "./useKnowledgeConsole";

defineProps<{
  scene: ConsoleScene;
  scenes: { id: ConsoleScene; icon: object; labelKey: string }[];
  inertItems: { icon: object; labelKey: string }[];
}>();
const emit = defineEmits<{ select: [id: ConsoleScene] }>();
const { t } = useTranslation();
</script>

<template>
  <aside class="side">
    <div class="brand-row">
      <span class="brand-ava">
        <el-icon :size="12">
          <MagicStick />
        </el-icon>
      </span>
      <span class="brand-text">KnowledgeAI</span>
    </div>
    <div class="ws-row">
      <span class="ws-dot" />
      <span class="ws-name">{{ t("page.hero.knowledgeaiTeam") }}</span>
      <el-icon
        :size="11"
        class="ws-arrow"
      >
        <ArrowDown />
      </el-icon>
    </div>

    <div class="nav-group">
      <div class="nav-title">
        {{ t("page.app-shell.workspaceSection") }}
      </div>
      <button
        v-for="item in scenes"
        :key="item.id"
        type="button"
        class="nav-item"
        :class="{ active: scene === item.id }"
        :aria-pressed="scene === item.id"
        @click="emit('select', item.id)"
      >
        <el-icon :size="13">
          <component :is="item.icon" />
        </el-icon>
        {{ t(item.labelKey) }}
        <span
          v-if="item.id === 'agent'"
          aria-hidden="true"
          class="nav-new"
        >{{ t("page.app-shell.new") }}</span>
      </button>
    </div>

    <div class="nav-group">
      <div class="nav-title">
        {{ t("page.app-shell.collaborationAndBilling") }}
      </div>
      <div
        v-for="item in inertItems.slice(0, 2)"
        :key="item.labelKey"
        class="nav-inert"
      >
        <el-icon :size="13">
          <component :is="item.icon" />
        </el-icon>
        {{ t(item.labelKey) }}
      </div>
    </div>

    <div class="nav-group">
      <div class="nav-title">
        {{ t("page.app-shell.system") }}
      </div>
      <div
        v-for="item in inertItems.slice(2)"
        :key="item.labelKey"
        class="nav-inert"
      >
        <el-icon :size="13">
          <component :is="item.icon" />
        </el-icon>
        {{ t(item.labelKey) }}
      </div>
    </div>
  </aside>
</template>

<style scoped src="../../styles/knowledge-console-sidebar.css"></style>
