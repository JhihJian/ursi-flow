# 助理可操作页面规范

assistant-web 对页面只有一类要求：遵循无障碍语义。满足本文各条，助理即可完整完成「感知 → 检索 → 读取 → 填写 → 触发」闭环，页面无需提供任何专用接口。条款与感知层实现一一对应，实现细节见 [assistant-web 实现方案](IMPLEMENTATION.md)。

## 要求

1. **可交互元素有角色。** 优先用原生标签（`button`、`a[href]`、`input`、`select`、`textarea`）；div/span 实现的控件必须补 `role` 并支持键盘操作。无角色的元素在助理的页面快照中不存在。
2. **控件有可访问名称。** 优先级：`aria-label` > `label[for]` > 包裹式 `label` > `placeholder`。图标按钮必须有 `aria-label`。名称业务化且稳定（`提交`，不是 `btn1`），这是助理定位控件的主要线索。
3. **页面有 landmark。** 每页有 `<main>`，导航、侧栏、弹层分别用 `nav`、`aside`、`dialog` 标注并带业务化 `aria-label`。`section`、`form` 须带 `aria-label` 才被识别为区域。
4. **状态用标准属性。** 禁用 `disabled` 或 `aria-disabled`，选中 `aria-selected`，展开折叠 `aria-expanded`，校验失败 `aria-invalid`，必填 `required`。自绘状态（class、data 属性）助理读不到。
5. **异步反馈可等待。** 加载中容器标 `aria-busy="true"`，结果落在 `role="status"`，错误落在 `role="alert"`，文本含业务结果（如「已保存：卡片 A」）。助理靠这三样判断动作是否完成。
6. **表单值受控同步。** 用 `value` + `onChange` 受控写法；拒绝输入时标 `aria-invalid` 并用 `role="alert"` 给原因，不要静默忽略。

## 典型反例

```html
<!-- 助理不可见、不可操作 -->
<div class="btn" onClick={...}>提交</div>
<input type="text" placeholder="标题" />
<span class="is-disabled">已禁用</span>
<div class="toast">已保存</div>

<!-- 正确写法 -->
<button type="button">提交</button>
<label for="title">标题</label><input id="title" type="text" />
<button type="button" disabled>已禁用</button>
<div role="status">已保存</div>
```

## 验收

用助理对页面实测一遍 snapshot → find → read → fill → click → wait 闭环即可，不逐条人工核对。增强项（长列表条目可区分、成组字段命名分组、原生 `<table>` 语义）做不做不影响助理可用，做了协作更准。
