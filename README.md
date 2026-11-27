# 校准参考证书失效后的签发与使用核对

计量中心使用的参考证书、校准作业、实验室通知与客户引用均为虚构。 资料入口按来源与原编号读取记录，保留发布方字段和缺值。

运行需要 Node.js 22.23.4，无第三方依赖。使用 `npm test` 检查资料可读性和编号索引。

```sh
npm run source
npm run source -- '参考证书'
npm run source -- '参考证书' 'R2'
```

原始资料位于 `data/laboratory-archive.json`。其中 `sets` 按来源分类，`id` 是该来源的资料编号，`facts` 是发送方实际提供的内容。同一业务对象可以对应多条原始资料。字段语义见[资料约定](docs/sources.md)。
