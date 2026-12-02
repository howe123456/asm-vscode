# 演示 2：Intel 语法的外部函数
# 由 main.s 调用，自动参与项目级构建

.intel_syntax noprefix

.text
.globl sum_squares
.type sum_squares, @function

# int sum_squares(int *arr, int count)
#   rdi = arr, esi = count
sum_squares:
    xor eax, eax            # sum = 0
    xor ecx, ecx            # i = 0

.Lloop:
    cmp ecx, esi
    jge .Ldone
    mov edx, DWORD PTR [rdi + rcx*4]
    imul edx, edx           # x * x
    add eax, edx
    inc ecx
    jmp .Lloop

.Ldone:
    ret
