<script setup lang="ts">
// 群机器人管理卡片（P1-5：从 IntegrationsPanel.vue 拆出的子组件）。
import { useTranslation } from "i18next-vue";
import { Plus, Delete, MagicStick, Check, CopyDocument } from "@element-plus/icons-vue";
import type { BotBinding } from "@/api/developer";

defineProps<{
  bots: BotBinding[];
  loading: boolean;
  botToken: { token: string; id: string } | null;
  copied: string;
  origin: string;
}>();
const emit = defineEmits<{
  create: [];
  toggle: [bot: BotBinding];
  remove: [id: string];
  copy: [text: string, tag: string];
}>();
const { t } = useTranslation();
</script>

<template>
  <!-- 群机器人 -->
  <div class="card">
    <div class="card-head">
      <div>
        <h3 class="card-title">
          <el-icon
            :size="14"
            class="title-ico"
          >
            <MagicStick />
          </el-icon>
          {{ t("page.developer.chatBotsSlackFeishuDingtalk") }}
        </h3>
        <p class="card-desc">
          {{ t("page.developer.pointThePlatformWebhookAtThe") }}
        </p>
      </div>
      <el-button
        size="small"
        :icon="Plus"
        @click="emit('create')"
      >
        {{ t("page.developer.newBot") }}
      </el-button>
    </div>
    <div class="body">
      <div
        v-if="botToken"
        class="token-box"
      >
        <p class="token-title">
          {{ t("page.developer.botTokenShownOnce") }}
        </p>
        <code class="token-code">{{ botToken.token }}</code>
        <div class="token-meta">
          <span>{{ t("page.developer.callbackUrl") }}:</span>
          <code class="token-url">{{ origin }}/api/integrations/bot/m/{{ botToken.token }}</code>
        </div>
        <el-button
          size="small"
          class="token-copy"
          @click="emit('copy', botToken.token, 'bottoken')"
        >
          <el-icon
            v-if="copied === 'bottoken'"
            class="ok-text"
          >
            <Check />
          </el-icon>
          <el-icon
            v-else
          >
            <CopyDocument />
          </el-icon>
          {{ copied === "bottoken" ? t("page.developer.copied") : t("page.developer.copy") }}
        </el-button>
      </div>
      <div
        v-if="loading"
        class="sk"
      />
      <p
        v-else-if="bots.length === 0"
        class="hint"
      >
        {{ t("page.developer.noBotsYetClickNewBot") }}
      </p>
      <table
        v-else
        class="tbl"
      >
        <thead>
          <tr>
            <th>{{ t("page.developer.name") }}</th>
            <th>{{ t("page.developer.platform") }}</th>
            <th>{{ t("page.developer.knowledgeBase") }}</th>
            <th class="right">
              {{ t("page.developer.actions") }}
            </th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="bot in bots"
            :key="bot.id"
          >
            <td>
              <div class="b-name">
                {{ bot.name }}
              </div>
              <div class="b-id">
                {{ bot.id }}
              </div>
            </td>
            <td>
              <span class="badge outline mono">{{ bot.platform }}</span>
            </td>
            <td>{{ bot.kbName ?? bot.kbId }}</td>
            <td class="right ops">
              <el-switch
                :model-value="bot.active"
                @change="() => emit('toggle', bot)"
              />
              <el-button
                size="small"
                text
                type="danger"
                :icon="Delete"
                @click="emit('remove', bot.id)"
              />
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
