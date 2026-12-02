# 演示 2：AT&T + libc + 多文件
# 依赖：lib.s、inc/consts.inc
# 使用前打开 libc 模式（命令：汇编: 切换 libc 模式）

.include "inc/consts.inc"

    .section .rodata
fmt:
    .string "sum of squares 0..%d = %d\n"

    .section .data
arr:
    .long 0, 1, 2, 3, 4, 5

    .text
    .globl main
    .type main, @function
main:
    lea arr(%rip), %rdi     # arr
    mov $COUNT, %esi        # count
    call sum_squares        # 定义在 lib.s

    mov %eax, %edx          # printf 第 3 个参数：sum
    mov $COUNT, %esi
    dec %esi                # printf 第 2 个参数：COUNT - 1
    lea fmt(%rip), %rdi
    xor %eax, %eax          # 无向量参数
    call printf

    xor %eax, %eax
    ret
