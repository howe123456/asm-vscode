# 演示 3：快速修复
# 把光标放在 nowhere 上，按 Ctrl+Shift+. 看修复建议

    .text
    .globl main
main:
    jmp nowhere
    ret
