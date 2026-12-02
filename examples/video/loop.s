# 演示 1：单文件循环
# 用途：断点、条件断点、logpoint、单步、寄存器面板
# 运行后退出码 = 55（1+2+...+10）

    .text
    .globl main
    .type main, @function
main:
    xor %rax, %rax          # sum = 0
    mov $1, %rcx            # i = 1

loop:
    add %rcx, %rax          # sum += i
    inc %rcx                # i++
    cmp $10, %rcx
    jle loop

    ret                     # 返回值 55
