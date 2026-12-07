# 🤖 Agent RL Rollout Viewer

一个强大的VSCode插件，用于可视化查看和分析Agent强化学习训练过程中的rollout轨迹数据。

## ✨ 特性

- 📚 **多 Rollout 地址**：Explorer 以可折叠根目录管理多个 Rollout 路径，各目录独立浏览
- 📁 **智能文件管理**：自动扫描和组织多个step文件夹
- 🎯 **智能聚类**：根据问句自动聚类相同的rollout样本
- 📊 **综合分排序**：分组 Rollout 默认按 Final reward 降序，避免高 Group、低 Single 的样本误排到首位
- 🧮 **Reward 分解**：并列展示 Final = Single × Group，支持三种指标切换排序和瓶颈提示
- 🎨 **优雅UI**：苹果风格设计，支持深色和浅色主题
- 💡 **Markdown渲染**：自动识别并格式化assistant的回复内容
- 🔍 **详细分析**：支持查看完整的对话轨迹、reward详情和元数据
- 📤 **扣分导出**：单条可导出 `<deductions>` 原文或中文 Markdown 扣分报告；当前 Step 下可一键合并导出全部 **deductions**（便于批量总结分析，API 亦支持 `mode=report`）

## 📸 截图

### TreeView Explorer
左侧按“Rollout 根目录 → Step”两级折叠展示；可从顶栏添加多个根目录，根目录行的铅笔按钮可修改显示名称

### 三栏可视化界面
- **左栏**：问句列表（自动聚类）
- **中栏**：Rollout样本（按分数排序）
- **右栏**：详细轨迹（可展开/折叠）

## 🚀 快速开始

### 安装

1. 下载 `.vsix` 文件
2. 在VSCode中：`Ctrl+Shift+P` → "Install from VSIX"
3. 选择下载的文件

### 使用

1. **添加 Rollout 文件夹**
   - 点击左侧活动栏的 Agent RL 图标
   - 点击 Rollout Explorer 顶栏的 `+`，可一次选择一个或多个目录
   - 也可通过命令面板执行 `Agent RL: Add Rollout Folder`

2. **浏览多个地址**
   - 每个 Rollout 根目录都是一个可折叠节点
   - 点击根目录行右侧的铅笔按钮可修改显示名称；清空名称可恢复默认文件夹名
   - 展开根目录后查看其中的所有 step
   - 右键根目录可打开 Viewer 或从列表移除（不会删除磁盘文件）

3. **查看数据**
   - 点击任意 step，自动加载并展示该 step 的所有 rollout 数据
   - 顶栏预览按钮在配置多个地址时会先让你选择要打开的根目录

## 📋 系统要求

- VSCode >= 1.84.0
- Node.js >= 16.0.0（开发时需要）
- Linux / macOS / Windows

## 🛠️ 从源码构建

```bash
# 克隆仓库
git clone https://github.com/cwxndl/Agent-RL-Rollout-Viewer.git
cd agent-rl-viewer

# 安装依赖
npm install

# 编译
npm run compile

# 打包
npm run package

# 安装到VSCode
code --install-extension agent-rl-rollout-viewer-0.2.7.vsix
```

## ⚙️ 配置

在VSCode设置中：

```json
{
  "agentRL.rolloutFolders": [
    "/path/to/rollout-a",
    "/path/to/rollout-b"
  ]
}
```

推荐通过 Rollout Explorer 顶栏的 `+` 管理目录，并通过根目录行的铅笔按钮修改名称。旧配置 `agentRL.rolloutFolder` 会在首次激活时自动迁移

## 📂 数据格式

插件支持以下JSON格式：

```json
{
  "timestamp": "2026-03-18T07:46:23",
  "request_id": "unique-id",
  "messages": [
    {
      "role": "system|user|assistant|tool",
      "content": "..."
    }
  ],
  "reward": {
    "score": 0.95,
    "reward_info": {
      "final_reward": 0.95,
      "llm_reward": 1.0,
      "rule_reward_info": {}
    }
  }
}
```

## 🎯 使用场景

- 🔬 **训练监控**：实时查看RL训练的rollout质量
- 📈 **效果分析**：对比不同step的训练效果
- 🐛 **问题诊断**：快速定位低分样本，分析失败原因
- ✅ **质量检查**：查看高分样本，验证模型能力

## 🤝 贡献

欢迎提交Issue和Pull Request！

## 📄 许可证

MIT License

## 🙏 致谢

- 参考了 [TrajV JSONL Viewer](https://github.com/LinXueyuanStdio/trajv)
- 使用 VSCode Extension API

## 📞 联系

如有问题或建议，请提交Issue
