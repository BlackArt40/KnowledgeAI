<script setup lang="ts">
// 报告协作评论面板（P1-5：从 AgentView.vue 拆出的子组件；样式在全局
// `@/styles/agent-view.css`，类名保持不变）。自管评论加载/新建（按引用 [n]
// 或通用）/回复/删除；删除权限 = 管理者（owner/admin）或评论作者或任务所有者。
// 只在该 tab 激活时挂载（v-else-if），挂载即拉取评论；taskId 变化时重拉。
import { computed, onMounted, ref, watch } from "vue";
import { useTranslation } from "i18next-vue";
import { Delete, Plus } from "@element-plus/icons-vue";
import { formatDateTime } from "@kai/shared/format";
import {
  fetchAgentComments,
  postAgentComment,
  deleteAgentComment,
  type AgentComment,
} from "@/api/agent";

const props = defineProps<{
  taskId: string;
  /** 任务引用列表（写入下拉的 [n] 选项；仅需 n） */
  citations: { n: number }[];
  taskUserId?: string;
  myUserId: string;
  canManage: boolean;
}>();

const { t, i18next } = useTranslation();

const comments = ref<AgentComment[]>([]);
const commentText = ref("");
const commentCite = ref("general");
const replyTo = ref<string | null>(null);
const replyText = ref("");

async function loadComments() {
  try {
    comments.value = await fetchAgentComments(props.taskId);
  } catch {
    comments.value = [];
  }
}

onMounted(() => void loadComments());
watch(() => props.taskId, () => void loadComments());

/** 删除评论：评论作者、任务所有者或管理者；服务端同样校验。 */
function canDeleteComment(c: AgentComment): boolean {
  return props.canManage || c.userId === props.myUserId || props.taskUserId === props.myUserId;
}

async function submitComment() {
  if (!commentText.value.trim()) return;
  const body: { text: string; citeN?: number } = { text: commentText.value.trim() };
  if (commentCite.value !== "general") body.citeN = Number(commentCite.value);
  await postAgentComment(props.taskId, body).catch(() => {});
  commentText.value = "";
  void loadComments();
}

async function submitReply(parentId: string) {
  if (!replyText.value.trim()) return;
  await postAgentComment(props.taskId, { text: replyText.value.trim(), parentId }).catch(() => {});
  replyText.value = "";
  replyTo.value = null;
  void loadComments();
}

async function removeComment(id: string) {
  const target = comments.value.find((c) => c.id === id);
  if (!target || !canDeleteComment(target)) return;
  await deleteAgentComment(props.taskId, id).catch(() => {});
  void loadComments();
}

const generalComments = computed(() => comments.value.filter((c) => c.citeN === undefined && !c.parentId));
const citeGroups = computed(() => {
  const map = new Map<number, AgentComment[]>();
  for (const c of comments.value) {
    if (c.citeN !== undefined && !c.parentId) {
      const arr = map.get(c.citeN) ?? [];
      arr.push(c);
      map.set(c.citeN, arr);
    }
  }
  return Array.from(map.entries());
});
const childrenOf = (pid: string) => comments.value.filter((c) => c.parentId === pid);
</script>

<template>
  <div class="comments">
    <div class="comment-new">
      <div class="cn-head">
        <el-icon
          :size="13"
          class="cn-ico"
        >
          <Plus />
        </el-icon>
        <span class="cn-title">{{ t("page.agent.addComment") }}</span>
        <el-select
          v-model="commentCite"
          size="small"
          class="cn-select"
        >
          <el-option
            value="general"
            :label="t('page.agent.generalComment')"
          />
          <el-option
            v-for="c in citations"
            :key="c.n"
            :value="String(c.n)"
            :label="t('page.agent.ref', { n: c.n })"
          />
        </el-select>
      </div>
      <textarea
        v-model="commentText"
        rows="2"
        class="cn-input"
        :placeholder="t('page.agent.writeACommentOrDiscussion')"
      />
      <p class="hint">
        {{ t("page.agent.mentionHint") }}
      </p>
      <div class="cn-foot">
        <el-button
          size="small"
          type="primary"
          :disabled="!commentText.trim()"
          @click="submitComment"
        >
          {{ t("page.agent.post") }}
        </el-button>
      </div>
    </div>
    <p
      v-if="comments.length === 0"
      class="empty-hint"
    >
      {{ t("page.agent.noCommentsYetAddTheFirst") }}
    </p>
    <template v-else>
      <div
        v-for="c in generalComments"
        :key="c.id"
      >
        <div class="comment">
          <div class="c-head">
            <span class="c-ava">{{ (c.userName || "?").charAt(0).toUpperCase() }}</span>
            <span class="c-name">{{ c.userName }}</span>
            <span class="c-time">{{ formatDateTime(c.createdAt, i18next.language) }}</span>
            <el-button
              v-if="canDeleteComment(c)"
              size="small"
              text
              :icon="Delete"
              class="c-del"
              :title="t('page.agent.delete')"
              @click="removeComment(c.id)"
            />
          </div>
          <p class="c-text">
            {{ c.text }}
          </p>
          <button
            type="button"
            class="c-reply"
            @click="replyTo = replyTo === c.id ? null : c.id"
          >
            {{ t("page.agent.reply") }}
          </button>
          <div
            v-if="replyTo === c.id"
            class="c-reply-box"
          >
            <input
              v-model="replyText"
              class="c-reply-input"
              :placeholder="t('page.agent.replyPlaceholder')"
            >
            <el-button
              size="small"
              @click="submitReply(c.id)"
            >
              {{ t("page.agent.reply") }}
            </el-button>
          </div>
          <div
            v-if="childrenOf(c.id).length > 0"
            class="c-children"
          >
            <div
              v-for="ch in childrenOf(c.id)"
              :key="ch.id"
              class="comment reply"
            >
              <div class="c-head">
                <span class="c-ava">{{ (ch.userName || "?").charAt(0).toUpperCase() }}</span>
                <span class="c-name">{{ ch.userName }}</span>
                <span class="c-time">{{ formatDateTime(ch.createdAt, i18next.language) }}</span>
                <el-button
                  v-if="canDeleteComment(ch)"
                  size="small"
                  text
                  :icon="Delete"
                  class="c-del"
                  :title="t('page.agent.delete')"
                  @click="removeComment(ch.id)"
                />
              </div>
              <p class="c-text">
                {{ ch.text }}
              </p>
            </div>
          </div>
        </div>
      </div>
      <div
        v-for="[n, list] in citeGroups"
        :key="n"
      >
        <div class="c-group">
          <span class="n-badge">{{ n }}</span>
          {{ t("page.agent.annotationOnRef", { n }) }}
        </div>
        <div
          v-for="c in list"
          :key="c.id"
          class="comment"
        >
          <div class="c-head">
            <span class="c-ava">{{ (c.userName || "?").charAt(0).toUpperCase() }}</span>
            <span class="c-name">{{ c.userName }}</span>
            <span class="c-time">{{ formatDateTime(c.createdAt, i18next.language) }}</span>
            <el-button
              v-if="canDeleteComment(c)"
              size="small"
              text
              :icon="Delete"
              class="c-del"
              :title="t('page.agent.delete')"
              @click="removeComment(c.id)"
            />
          </div>
          <p class="c-text">
            {{ c.text }}
          </p>
        </div>
      </div>
    </template>
  </div>
</template>
